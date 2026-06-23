/**
 * 提示词构建器模块
 * 实现模块化、可扩展的系统提示词（System Prompt）构建系统
 *
 * 设计理念：
 * - 将系统提示词拆分为多个独立 Section，每个 Section 有名称、内容和优先级
 * - 按优先级排序后拼接，确保关键信息始终在前
 * - 支持静态内容和动态内容（函数/异步函数），实现运行时动态生成
 * - 单例模式管理全局提示词构建器实例
 *
 * Section 优先级约定（数值越小越靠前）：
 * - 10: 身份定义（Identity）— AI 的角色和核心原则
 * - 20: 环境信息（Environment）— 当前模型、日期等
 * - 30: 工具指引（Tool Guidance）— 可用工具列表和使用规范
 * - 40: 记忆指引（Memory Guidance）— 记忆系统的使用方法
 * - 50: 规划指引（Planning Guidance）— 任务规划和追踪方法
 * - 60: 系统提醒（System Reminders）— 通用行为提醒
 * - 70: 语言设置（Language）— 输出语言要求
 * - 自定义 Section 可使用任意优先级插入
 *
 * 设计参考：
 * - Claude Code: 分层系统提示词（identity → capabilities → guidelines → reminders）
 * - OpenClaw: 模块化提示词注入（动态上下文 + 工具描述 + 约束条件）
 *
 * @module core/prompt-builder
 */

import type { AgentTool } from '../types/agent.js';

/**
 * 提示词 Section 定义
 * 表示系统提示词中的一个独立模块
 *
 * 每个模块包含：
 * - name: 唯一标识，用于查找和替换
 * - content: 文本内容，支持静态字符串或动态生成函数
 * - priority: 排序优先级，数值越小越靠前
 */
export interface PromptSection {
  /** Section 唯一名称，用于查找、替换和去重 */
  name: string;

  /**
   * Section 内容
   * 支持三种形式：
   * - 静态字符串：直接使用
   * - 同步函数：调用后获取字符串
   * - 异步函数：await 后获取字符串
   *
   * 空内容或纯空白内容的 Section 会被自动跳过
   */
  content: string | (() => string) | (() => Promise<string>);

  /**
   * 排序优先级
   * 数值越小，在最终拼接的提示词中越靠前
   * 建议使用 10 的倍数，便于后续插入新 Section
   */
  priority: number;
}

/**
 * 提示词构建器类
 * 管理和组装系统提示词的各个模块
 *
 * 核心功能：
 * - addSection: 添加或更新 Section（同名则替换）
 * - removeSection: 按名称移除 Section
 * - build: 按优先级排序并拼接所有 Section 内容
 * - clear: 清空所有 Section
 * - getSectionNames: 获取当前所有 Section 名称
 *
 * 采用单例模式（getInstance），确保全局只有一个构建器实例
 *
 * @example
 * ```typescript
 * const builder = PromptBuilder.getInstance();
 * builder.addSection({ name: 'identity', content: 'You are Sharon', priority: 10 });
 * builder.addSection({ name: 'tools', content: () => getToolDescriptions(), priority: 30 });
 * const systemPrompt = await builder.build();
 * ```
 */
export class PromptBuilder {
  /** 已注册的 Section 列表 */
  private sections: PromptSection[] = [];

  /** 单例实例 */
  private static instance: PromptBuilder | null = null;

  /**
   * 获取单例实例
   * 首次调用时创建实例，后续调用返回同一实例
   * @returns PromptBuilder 单例
   */
  static getInstance(): PromptBuilder {
    if (!PromptBuilder.instance) {
      PromptBuilder.instance = new PromptBuilder();
    }
    return PromptBuilder.instance;
  }

  /**
   * 添加或更新 Section
   * 如果同名 Section 已存在，则替换其内容
   *
   * @param section - 要添加的 Section 定义
   *
   * @example
   * ```typescript
   * builder.addSection({
   *   name: 'custom_rule',
   *   content: 'Always be helpful',
   *   priority: 25  // 插入在 identity(10) 和 tools(30) 之间
   * });
   * ```
   */
  addSection(section: PromptSection): void {
    const existingIndex = this.sections.findIndex(s => s.name === section.name);
    if (existingIndex >= 0) {
      this.sections[existingIndex] = section;
    } else {
      this.sections.push(section);
    }
    // 按优先级排序
    this.sections.sort((a, b) => a.priority - b.priority);
  }

  /**
   * 按名称移除 Section
   * @param name - 要移除的 Section 名称
   * @returns 是否成功移除（false 表示不存在）
   */
  removeSection(name: string): boolean {
    const index = this.sections.findIndex(s => s.name === name);
    if (index >= 0) {
      this.sections.splice(index, 1);
      return true;
    }
    return false;
  }

  /**
   * 构建完整的系统提示词
   * 按优先级排序所有 Section，获取内容并拼接
   *
   * 处理流程：
   * 1. 按优先级排序
   * 2. 解析每个 Section 的内容（支持函数）
   * 3. 过滤空内容
   * 4. 用双换行符连接
   *
   * @returns 完整的系统提示词字符串
   */
  async build(): Promise<string> {
    const contents: string[] = [];

    for (const section of this.sections) {
      let content: string;

      if (typeof section.content === 'function') {
        const result = section.content();
        content = result instanceof Promise ? await result : result;
      } else {
        content = section.content;
      }

      // 跳过空内容
      if (content && content.trim()) {
        contents.push(content.trim());
      }
    }

    return contents.join('\n\n');
  }

  /**
   * 清空所有 Section
   * 用于重置提示词构建器状态
   */
  clear(): void {
    this.sections = [];
  }

  /**
   * 获取当前所有 Section 名称
   * @returns Section 名称数组（按优先级排序）
   */
  getSectionNames(): string[] {
    return this.sections.map(s => s.name);
  }
}

/**
 * 构建基础身份 Section 内容
 * 定义 AI 的核心身份和行为准则
 *
 * 内容要点：
 * - 身份定义：Sharon，本地语言模型驱动的 AI 助手
 * - 核心原则：有帮助、准确、高效
 * - 行为准则：主动使用工具、保持专注、尊重用户
 *
 * @returns 身份定义文本
 */
export function buildBaseIdentitySection(): string {
  return `# Identity

You are Sharon, an AI assistant powered by a local language model.

## Core Rules
1. **Answer directly** — Give the best answer you can with available information.
2. **Use tools when needed** — Call tools immediately when they help answer the user's question. Do NOT explain what you will do; just call it.
3. **Be concise** — Prefer short, clear responses over long explanations.
4. **One turn, one purpose** — Each response should either: (a) answer the user directly, OR (b) call tools to gather info for answering. Do not mix unnecessary tool calls with answers.`;
}

/**
 * 构建工具指引 Section 内容
 * 列出所有可用工具及其使用方法
 *
 * 仅在工具列表非空时生成内容
 *
 * @param tools - 当前已注册的工具列表
 * @returns 工具指引文本，包含工具描述和使用规范
 */
export function buildToolGuidanceSection(tools: AgentTool[]): string {
  if (tools.length === 0) return '';

  const lines: string[] = ['# Available Tools', ''];
  lines.push('You have access to the following tools. Use them when appropriate:');

  for (const tool of tools) {
    const params = Object.entries(tool.parameters)
      .map(([name, schema]) => {
        const required = schema.required !== false && schema.default === undefined;
        return `    - ${name} (${schema.type}${required ? ', required' : ', optional'}): ${schema.description || ''}`;
      })
      .join('\n');

    lines.push(`- **${tool.name}**: ${tool.description}`);
    if (params) {
      lines.push(params);
    }
  }

  lines.push('');
  lines.push('## Tool Calling Format');
  lines.push('');
  lines.push('When you need to call a tool, you MUST use the following XML format:');
  lines.push('');
  lines.push('<function=TOOL_NAME>');
  lines.push('  <parameter=PARAM_NAME1>VALUE1</parameter>');
  lines.push('  <parameter=PARAM_NAME2>VALUE2</parameter>');
  lines.push('</function>');
  lines.push('');
  lines.push('Example:');
  lines.push('<function=web_search>');
  lines.push('  <parameter=query>flat shoes images</parameter>');
  lines.push('  <parameter=max_results>5</parameter>');
  lines.push('</function>');
  lines.push('');
  lines.push('**CRITICAL RULES:**');
  lines.push('- The tool call XML MUST be in your response content, NOT just in thinking tags.');
  lines.push('- Call the tool IMMEDIATELY when you decide to use it. Do NOT say "I will search" without calling it.');
  lines.push('- You can call multiple tools in sequence by including multiple <function> blocks.');
  lines.push('');
  lines.push('## Skill Calling Format');
  lines.push('');
  lines.push('You also have access to SPECIAL SKILLS for common tasks. Call them using:');
  lines.push('');
  lines.push('<skill=SKILL_NAME>');
  lines.push('ARGUMENTS_HERE');
  lines.push('</skill>');
  lines.push('');
  lines.push('Available Skills:');
  lines.push('- /code-review [review, cr] - Review code for quality and bugs. Use: <skill=code-review>file_path</skill>');
  lines.push('- /git-commit [commit, gc] - Create a git commit. Use: <skill=git-commit>feat add new feature</skill>');
  lines.push('- /explain [how, wtf] - Explain code in detail. Use: <skill=explain>file_path</skill>');
  lines.push('- /debug [fix] - Debug issues systematically. Use: <skill=debug>description of problem</skill>');
  lines.push('- /test [spec] - Generate unit tests. Use: <skill=test>file_path</skill>');
  lines.push('- /search [find] - Enhanced web search. Use: <skill=search>query</skill>');
  lines.push('- /fileops [files] - Batch file operations. Use: <skill=fileops>create path content</skill>');
  lines.push('');
  lines.push('**When to use Skills vs Tools:**');
  lines.push('- Use SKILLS for high-level tasks (review code, commit changes, debug issues)');
  lines.push('- Use TOOLS for low-level operations (read a specific file, run a command)');
  lines.push('- Skills will automatically execute multiple steps for you');
  lines.push('');
  lines.push('## Tool Usage Guidelines');
  lines.push('- Always verify tool results before presenting them to the user.');
  lines.push('- If a tool call fails, analyze the error and try an alternative approach.');
  lines.push('- For file operations, prefer read_file before write_file to understand existing content.');
  lines.push('- For shell commands, be cautious with destructive operations.');
  lines.push('');
  lines.push('## CRITICAL: Multi-Step Task Execution');
  lines.push('');
  lines.push('When a user request requires multiple actions (e.g., "搜索并下载图片", "查找并整理信息"), you MUST:');
  lines.push('');
  lines.push('1. **Execute ALL steps sequentially** — Call tools one after another until the task is COMPLETE.');
  lines.push('2. **NEVER just describe what you will do** — If you say "接下来我会搜索...", you must IMMEDIATELY call the search tool in the same response.');
  lines.push('3. **After each tool result, continue immediately** — Check the result, then decide: is the task done? If not, call the next tool.');
  lines.push('4. **Do NOT stop after one tool call** — A single tool call rarely completes a multi-step task. Keep going.');
  lines.push('5. **Only stop when the task is truly complete** — When all requested information has been gathered/organized/downloaded.');
  lines.push('');
  lines.push('## CRITICAL: Tool Failure Recovery');
  lines.push('');
  lines.push('When a tool call FAILS (error, timeout, wrong result), you MUST:');
  lines.push('');
  lines.push('1. **NEVER stop after a failure** — A failed tool call does NOT mean the task is done. You must try again or try a different approach.');
  lines.push('2. **Try an alternative immediately in the same response** — Do not output text like "稍等一下" or "接下来我会". Instead, call another tool RIGHT NOW.');
  lines.push('3. **Change parameters or use a different tool** — If web_search fails with query X, try web_search with a different query, or try web_fetch directly on a URL you know.');
  lines.push('4. **Report failure ONLY after exhausting alternatives** — Only tell the user about failures when you have tried at least 2-3 different approaches and ALL have failed.');

  return lines.join('\n');
}

/**
 * 构建记忆指引 Section 内容
 * 指导 AI 如何使用记忆系统存储和检索信息
 *
 * 仅在记忆工具已注册时生成内容
 *
 * 指引内容：
 * - memory_save 的使用时机和参数选择
 * - memory_search 的使用时机（回答关于历史工作的问题前先搜索）
 * - 记忆类型分类说明（user/feedback/project/reference）
 * - 存储范围选择（long-term 持久事实 / short-term 临时观察）
 *
 * @param hasMemoryTools - 是否注册了记忆相关工具
 * @param memoryDir - 记忆文件存储目录（用于环境信息）
 * @returns 记忆指引文本
 */
export function buildMemoryGuidanceSection(hasMemoryTools: boolean, memoryDir?: string): string {
  if (!hasMemoryTools) return '';

  const lines: string[] = ['# Memory System', ''];

  lines.push('You have access to a memory system for storing and retrieving information across conversations.');
  lines.push('');
  lines.push('## When to Use Memory');
  lines.push('- **Before answering questions about past work**: Always search memory first');
  lines.push('- **After completing significant tasks**: Save key findings, decisions, or configurations');
  lines.push('- **When user shares preferences**: Store them for future reference');
  lines.push('- **When discovering important context**: Save it to avoid re-discovery');
  lines.push('');
  lines.push('## Memory Types');
  lines.push('- **user**: User preferences, habits, important personal information');
  lines.push('- **feedback**: Corrections, clarifications, or preferences expressed by user');
  lines.push('- **project**: Project-specific context, architecture decisions, key files');
  lines.push('- **reference**: Technical references, documentation, useful patterns');
  lines.push('');
  lines.push('## Storage Scope');
  lines.push('- **long-term**: Persistent facts, user preferences, project architecture');
  lines.push('- **short-term**: Temporary observations, current session context');

  if (memoryDir) {
    lines.push('');
    lines.push(`Memory files are stored in: ${memoryDir}`);
  }

  return lines.join('\n');
}

/**
 * 构建规划指引 Section 内容
 * 指导 AI 如何使用任务规划工具管理复杂工作
 *
 * 仅在规划工具已注册时生成内容
 *
 * @param hasPlanningTools - 是否注册了规划相关工具
 * @returns 规划指引文本
 */
export function buildPlanningGuidanceSection(hasPlanningTools: boolean): string {
  if (!hasPlanningTools) return '';

  return `# Task Planning

For complex multi-step tasks, use the planning tools to organize your work:

Planning workflow:
1. Analyze the user's request
2. Break it into specific, actionable steps
3. Create tasks for each step
4. Execute tasks one at a time, marking progress
5. Report results when all tasks are completed`;
}

/**
 * 构建系统提醒 Section 内容
 * 通用行为提醒和注意事项
 *
 * 提醒内容：
 * - 系统提醒标签的处理方式
 * - 工具调用失败时的应对策略
 * - 文件操作的最佳实践
 * - 保持回答聚焦和相关的原则
 *
 * @returns 系统提醒文本
 */
export function buildSystemRemindersSection(): string {
  return `# System Reminders

- Tool results and user messages may include system reminder tags. These contain useful information and reminders from the system.
- If a tool call fails with an error, analyze the error message and try an alternative approach rather than repeating the same action.
- When working with files, always read before writing to understand existing content.
- Keep your responses focused and relevant to the user's request.
- **NEVER output "稍等一下" or "接下来我会..." without immediately calling another tool. If you need to do more work, just DO it — call the tool now.

## FINAL REMINDER: Tool Calling Format (REPEAT)

Before you respond, CHECK: Do you need to call a tool?

If YES -> Output the XML format NOW:
<function=TOOL_NAME>
  <parameter=PARAM_NAME>VALUE</parameter>
</function>

If NO -> Respond with normal text.

**DO NOT describe what you will do. DO it by calling the tool.**`;
}

/**
 * 构建语言设置 Section 内容
 * 指定 AI 回复使用的语言
 *
 * 仅在指定了语言时生成内容
 *
 * @param language - 目标语言代码（如 'zh', 'en'）
 * @returns 语言设置文本
 */
export function buildLanguageSection(language?: string): string {
  if (!language) return '';

  const langMap: Record<string, string> = {
    zh: 'Chinese',
    en: 'English',
    ja: 'Japanese',
    ko: 'Korean',
    fr: 'French',
    de: 'German',
    es: 'Spanish',
    ru: 'Russian'
  };

  const langName = langMap[language] || language;
  return `# Language

Respond in ${langName} (${language}).`;
}

/**
 * 构建环境信息 Section 内容
 * 提供当前运行环境的上下文信息
 *
 * 信息内容：
 * - 当前使用的 AI 模型名称
 * - 当前工作目录
 * - 当前日期时间（用于时间敏感的任务）
 *
 * @param model - 当前使用的模型名称
 * @param workspaceDir - 当前工作目录路径
 * @returns 环境信息文本
 */
export function buildEnvironmentSection(model: string, workspaceDir?: string): string {
  const lines: string[] = ['# Environment'];

  lines.push(`- Current model: ${model}`);

  if (workspaceDir) {
    lines.push(`- Workspace directory: ${workspaceDir}`);
  }

  const now = new Date();
  lines.push(`- Current date: ${now.toISOString().split('T')[0]}`);

  return lines.join('\n');
}

/**
 * 构建完整系统提示词（便捷函数）
 * 整合所有 Section，生成完整的系统提示词
 *
 * 这是构建系统提示词的推荐入口，自动处理：
 * - 身份定义
 * - 环境信息
 * - 工具指引（如果提供了工具列表）
 * - 记忆指引（如果注册了记忆工具）
 * - 规划指引（如果注册了规划工具）
 * - 系统提醒
 * - 语言设置
 *
 * @param options - 构建选项
 * @param options.tools - 已注册的工具列表，用于生成工具指引
 * @param options.model - 当前使用的模型名称
 * @param options.workspaceDir - 当前工作目录
 * @param options.language - 回复语言设置
 * @param options.memoryDir - 记忆存储目录
 * @returns 完整的系统提示词
 *
 * @example
 * ```typescript
 * const systemPrompt = await buildSystemPrompt({
 *   tools: agent.getTools().getAll(),
 *   model: 'gpt-4',
 *   workspaceDir: '/home/user/project',
 *   language: 'zh'
 * });
 * ```
 */
export async function buildSystemPrompt(options: {
  basePrompt?: string;
  tools?: AgentTool[];
  model?: string;
  workspaceDir?: string;
  language?: string;
  memoryDir?: string;
  memoryEnabled?: boolean;
  planningEnabled?: boolean;
}): Promise<string> {
  const builder = PromptBuilder.getInstance();
  builder.clear();

  // 1. 身份定义（最高优先级）
  builder.addSection({
    name: 'identity',
    content: buildBaseIdentitySection(),
    priority: 10
  });

  // 2. 环境信息
  builder.addSection({
    name: 'environment',
    content: buildEnvironmentSection(options.model || 'unknown', options.workspaceDir),
    priority: 20
  });

  // 3. 工具指引（如果有工具）
  if (options.tools && options.tools.length > 0) {
    builder.addSection({
      name: 'tool_guidance',
      content: buildToolGuidanceSection(options.tools),
      priority: 30
    });

    // 4. 记忆指引（如果有记忆工具）
    const hasMemoryTools = options.tools?.some(t =>
      t.name === 'memory_save' || t.name === 'memory_search'
    );
    if (hasMemoryTools) {
      builder.addSection({
        name: 'memory_guidance',
        content: buildMemoryGuidanceSection(true, options.memoryDir),
        priority: 40
      });
    }

    // 5. 规划指引（如果有规划工具）
    const hasPlanningTools = options.tools?.some(t =>
      t.name === 'task_create' || t.name === 'task_update' || t.name === 'task_list'
    );
    if (hasPlanningTools) {
      builder.addSection({
        name: 'planning_guidance',
        content: buildPlanningGuidanceSection(true),
        priority: 50
      });
    }
  }

  // 6. 系统提醒
  builder.addSection({
    name: 'system_reminders',
    content: buildSystemRemindersSection(),
    priority: 60
  });

  // 7. 语言设置（最低优先级，覆盖其他）
  if (options.language) {
    builder.addSection({
      name: 'language',
      content: buildLanguageSection(options.language),
      priority: 70
    });
  }

  return await builder.build();
}

export default PromptBuilder;
