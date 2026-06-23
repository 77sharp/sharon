/**
 * 记忆系统内置工具模块
 * 提供 AI Agent 可调用的记忆操作工具
 * 
 * 本模块将 MemoryManager 的功能封装为 AgentTool 接口的工具，
 * 使 AI 可以在对话中主动保存、搜索、读取和列举记忆信息。
 * 
 * 工具列表：
 * - memory_save: 保存记忆到长期存储（MEMORY.md）或短期存储（每日笔记）
 * - memory_search: 在所有记忆文件中搜索匹配内容，返回按相关度排序的结果
 * - memory_read: 读取指定记忆文件的内容，支持按行范围读取
 * - memory_list: 列出所有记忆文件及其大小和修改时间
 * 
 * 工具注册方式：
 * ```typescript
 * const memoryManager = new MemoryManager({ memoryDir: '~/.sharon/memory' });
 * const memoryTools = createMemoryTools(memoryManager);
 * // 注册到 Agent 的工具管理器
 * Object.values(memoryTools).forEach(tool => agent.getTools().register(tool));
 * ```
 * 
 * 设计参考：
 * - Claude Code: 记忆工具的参数设计和类型分类
 * - OpenClaw: 记忆搜索和读取的接口设计
 * 
 * @module core/memory-tools
 */

import type { AgentTool, ToolResult } from '../types/agent.js';
import type { MemoryManager } from './memory-manager.js';

/**
 * 创建记忆系统工具集
 * 
 * 工厂函数，接收 MemoryManager 实例，返回包含所有记忆工具的记录。
 * 每个工具都符合 AgentTool 接口，可直接注册到 ToolManager。
 * 
 * 工具与 MemoryManager 方法的映射关系：
 * - memorySave → MemoryManager.saveMemory()
 * - memorySearch → MemoryManager.search()
 * - memoryRead → MemoryManager.readFileContent()
 * - memoryList → MemoryManager.listFiles()
 * 
 * @param memoryManager - 记忆管理器实例，提供底层的记忆操作能力
 * @returns 工具名称到工具对象的映射（memorySave, memorySearch, memoryRead, memoryList）
 */
export function createMemoryTools(memoryManager: MemoryManager): Record<string, AgentTool> {
  return {
    /**
     * 记忆保存工具
     * 允许 AI 将重要信息保存到记忆系统中，供后续对话参考
     * 
     * 使用场景：
     * - 用户表达了偏好或要求 → 保存为 user 类型
     * - 用户给出了方法指导或反馈 → 保存为 feedback 类型
     * - 需要记录项目上下文或架构决策 → 保存为 project 类型
     * - 需要引用外部系统或文档 → 保存为 reference 类型
     * 
     * 存储范围选择指南：
     * - long-term: 持久化事实、用户偏好、关键决策（写入 MEMORY.md）
     * - short-term: 临时观察、日常记录、待办事项（写入每日笔记）
     * 
     * 参数验证：
     * - type 必须是 user/feedback/project/reference 之一
     * - content 不能为空
     * - scope 默认为 short-term
     * - description 为可选项，用于生成标题
     * 
     * 返回格式：
     * - 成功: "Memory saved to [文件路径]"
     * - 失败: 具体的错误信息
     */
    memorySave: {
      name: 'memory_save',
      description:
        'Save a piece of information to memory for future reference. ' +
        'Use "long-term" scope for durable facts, preferences, and decisions. ' +
        'Use "short-term" scope for temporary context and daily observations. ' +
        'Memory types: "user" (user preferences/role), "feedback" (guidance on approach), ' +
        '"project" (project context/ongoing work), "reference" (external system pointers).',
      parameters: {
        /** 记忆类型，决定信息的分类标签 */
        type: {
          type: 'string',
          description: 'Memory type: user, feedback, project, or reference',
          enum: ['user', 'feedback', 'project', 'reference']
        },
        /** 记忆正文内容，不能为空 */
        content: {
          type: 'string',
          description: 'The memory content to save'
        },
        /** 记忆摘要/标题，用于搜索展示和 MEMORY.md 中的标题生成 */
        description: {
          type: 'string',
          description: 'Brief description or summary of the memory (optional)',
          default: ''
        },
        /** 存储范围：long-term 写入 MEMORY.md，short-term 写入每日笔记 */
        scope: {
          type: 'string',
          description: 'Where to save: "long-term" for MEMORY.md, "short-term" for daily notes',
          enum: ['long-term', 'short-term'],
          default: 'short-term'
        }
      },
      /**
       * 执行记忆保存
       * 
       * 执行流程：
       * 1. 提取并验证参数（类型、内容、范围）
       * 2. 调用 MemoryManager.saveMemory() 保存到对应存储
       * 3. 返回保存结果（成功/失败 + 文件路径）
       * 
       * @param args - 工具参数（type, content, description, scope）
       * @returns 保存结果，包含成功状态和文件路径或错误信息
       */
      async execute(args: Record<string, unknown>): Promise<ToolResult> {
        const type = String(args.type ?? '');
        const content = String(args.content ?? '');
        const description = args.description ? String(args.description) : undefined;
        const scope = String(args.scope ?? 'short-term');

        const validTypes = ['user', 'feedback', 'project', 'reference'];
        if (!validTypes.includes(type)) {
          return {
            success: false,
            data: null,
            error: `Invalid memory type: ${type}. Must be one of: ${validTypes.join(', ')}`
          };
        }

        if (!content || content.trim().length === 0) {
          return {
            success: false,
            data: null,
            error: 'Memory content cannot be empty'
          };
        }

        const result = await memoryManager.saveMemory({
          type: type as 'user' | 'feedback' | 'project' | 'reference',
          content,
          description,
          scope: (scope as 'long-term' | 'short-term')
        });

        if (result.success) {
          return {
            success: true,
            data: `Memory saved to ${result.path}`
          };
        } else {
          return {
            success: false,
            data: null,
            error: result.error || 'Failed to save memory'
          };
        }
      }
    },

    /**
     * 记忆搜索工具
     * 在所有记忆文件中搜索与查询相关的内容
     * 
     * 使用场景：
     * - 回答关于用户偏好的问题前，先搜索记忆
     * - 确认之前是否讨论过某个话题
     * - 查找项目相关的历史决策
     * - 检索之前保存的参考信息
     * 
     * 搜索范围：
     * - MEMORY.md（长期记忆）
     * - 所有每日笔记（短期记忆）
     * 
     * 结果排序：
     * - 按相关度分数降序排列
     * - score = 匹配的关键词数 / 总关键词数
     * 
     * 结果格式：
     * 每条结果包含：序号、类型标签、文件路径、时间描述、相关度分数、内容片段
     * 
     * 示例输出：
     * ```
     * 1. [user] MEMORY.md (2 days ago, score: 0.85)
     *    偏好使用 TypeScript 进行开发
     * ```
     */
    memorySearch: {
      name: 'memory_search',
      description:
        'Search your memory for information relevant to a query. ' +
        'Searches both long-term memory (MEMORY.md) and daily notes. ' +
        'Returns matching snippets with relevance scores.',
      parameters: {
        /** 搜索查询关键词或短语 */
        query: {
          type: 'string',
          description: 'Search query - keywords or phrases to find in memory'
        },
        /** 最大返回结果数量，默认 10 */
        max_results: {
          type: 'number',
          description: 'Maximum number of results to return (default: 10)',
          default: 10
        }
      },
      /**
       * 执行记忆搜索
       * 
       * 执行流程：
       * 1. 验证查询参数非空
       * 2. 调用 MemoryManager.search() 执行搜索
       * 3. 格式化搜索结果（序号、类型、路径、时间、分数、片段）
       * 4. 返回格式化的结果文本
       * 
       * @param args - 工具参数（query, max_results）
       * @returns 格式化的搜索结果文本或错误信息
       */
      async execute(args: Record<string, unknown>): Promise<ToolResult> {
        const query = String(args.query ?? '');
        const maxResults = args.max_results ? Number(args.max_results) : undefined;

        if (!query || query.trim().length === 0) {
          return {
            success: false,
            data: null,
            error: 'Search query cannot be empty'
          };
        }

        try {
          const results = await memoryManager.search(query, maxResults);

          if (results.length === 0) {
            return {
              success: true,
              data: 'No matching memories found'
            };
          }

          const formatted = results.map((r, i) => {
            const typeTag = r.type ? `[${r.type}]` : '';
            const age = memoryAgeText(r.mtimeMs);
            return `${i + 1}. ${typeTag} ${r.filePath} (${age}, score: ${r.score.toFixed(2)})\n   ${r.snippet.split('\n').join('\n   ')}`;
          }).join('\n\n');

          return {
            success: true,
            data: formatted
          };
        } catch (error) {
          return {
            success: false,
            data: null,
            error: error instanceof Error ? error.message : String(error)
          };
        }
      }
    },

    /**
     * 记忆文件读取工具
     * 读取指定记忆文件的完整或部分内容
     * 
     * 使用场景：
     * - 搜索到相关记忆后，读取完整内容
     * - 查看 MEMORY.md 中的所有长期记忆
     * - 查看特定日期的每日笔记
     * - 分页读取大型记忆文件
     * 
     * 常用路径：
     * - "MEMORY.md" - 长期记忆入口点
     * - "memory/2026-05-09.md" - 指定日期的每日笔记
     * 
     * 分页读取：
     * - from: 起始行号（从 0 开始）
     * - lines: 读取行数（0 或不指定表示读取全部）
     * 
     * 示例：
     * - 读取 MEMORY.md 前 50 行：path="MEMORY.md", from=0, lines=50
     * - 读取每日笔记全部内容：path="memory/2026-05-09.md"
     */
    memoryRead: {
      name: 'memory_read',
      description:
        'Read the contents of a specific memory file. ' +
        'Use "MEMORY.md" for long-term memory, or paths like "memory/2026-05-09.md" for daily notes.',
      parameters: {
        /** 要读取的文件路径（相对于记忆根目录） */
        path: {
          type: 'string',
          description: 'Memory file path relative to memory directory (e.g., "MEMORY.md" or "memory/2026-05-09.md")'
        },
        /** 起始行号（从 0 开始），默认 0 */
        from: {
          type: 'number',
          description: 'Start line number (0-based, default: 0)',
          default: 0
        },
        /** 读取行数，0 或不指定表示读取全部 */
        lines: {
          type: 'number',
          description: 'Number of lines to read (default: all)',
          default: 0
        }
      },
      /**
       * 执行记忆文件读取
       * 
       * 执行流程：
       * 1. 验证路径参数非空
       * 2. 调用 MemoryManager.readFileContent() 读取内容
       * 3. 返回文件内容字符串
       * 
       * @param args - 工具参数（path, from, lines）
       * @returns 文件内容字符串或错误信息
       */
      async execute(args: Record<string, unknown>): Promise<ToolResult> {
        const path = String(args.path ?? '');
        const from = args.from ? Number(args.from) : undefined;
        const lines = args.lines ? Number(args.lines) : undefined;

        if (!path) {
          return {
            success: false,
            data: null,
            error: 'File path is required'
          };
        }

        try {
          const content = await memoryManager.readFileContent(path, from, lines);
          return {
            success: true,
            data: content
          };
        } catch (error) {
          return {
            success: false,
            data: null,
            error: error instanceof Error ? error.message : String(error)
          };
        }
      }
    },

    /**
     * 记忆文件列表工具
     * 列出所有可用的记忆文件及其元数据
     * 
     * 使用场景：
     * - 在搜索或读取前，先了解有哪些记忆文件
     * - 检查记忆系统的使用情况
     * - 确认记忆是否已正确保存
     * 
     * 返回格式：
     * 每个文件条目包含：
     * - 文件路径（相对于记忆根目录）
     * - 文件大小（B 或 KB）
     * - 最后修改时间描述（today / yesterday / N days ago）
     * 
     * 示例输出：
     * ```
     * - MEMORY.md (2.3 KB, today)
     * - memory/2026-05-09.md (512 B, today)
     * - memory/2026-05-08.md (1.1 KB, yesterday)
     * ```
     */
    memoryList: {
      name: 'memory_list',
      description:
        'List all available memory files with their sizes and last modified times. ' +
        'Use this to discover what memories exist before reading or searching.',
      parameters: {},
      /**
       * 执行记忆文件列表查询
       * 
       * 执行流程：
       * 1. 调用 MemoryManager.listFiles() 获取文件列表
       * 2. 格式化每个文件的信息（路径、大小、修改时间）
       * 3. 返回格式化的列表文本
       * 
       * @param _args - 无参数（保留接口一致性）
       * @returns 格式化的文件列表文本或错误信息
       */
      async execute(_args: Record<string, unknown>): Promise<ToolResult> {
        try {
          const files = await memoryManager.listFiles();

          if (files.length === 0) {
            return {
              success: true,
              data: 'No memory files found. Use memory_save to create memories.'
            };
          }

          const formatted = files.map(f => {
            const size = f.size < 1024
              ? `${f.size} B`
              : `${(f.size / 1024).toFixed(1)} KB`;
            const age = memoryAgeText(f.mtimeMs);
            return `- ${f.path} (${size}, ${age})`;
          }).join('\n');

          return {
            success: true,
            data: formatted
          };
        } catch (error) {
          return {
            success: false,
            data: null,
            error: error instanceof Error ? error.message : String(error)
          };
        }
      }
    }
  };
}

/**
 * 生成记忆文件的时间描述文本
 * 将文件的最后修改时间转换为人类可读的相对时间描述
 * 
 * 转换规则：
 * - 0 天前 → "today"
 * - 1 天前 → "yesterday"
 * - N 天前 → "N days ago"
 * 
 * @param mtimeMs - 文件最后修改时间的时间戳（毫秒）
 * @returns 人类可读的时间描述字符串
 */
function memoryAgeText(mtimeMs: number): string {
  const days = Math.max(0, Math.floor((Date.now() - mtimeMs) / 86_400_000));
  if (days === 0) return 'today';
  if (days === 1) return 'yesterday';
  return `${days} days ago`;
}

export default createMemoryTools;
