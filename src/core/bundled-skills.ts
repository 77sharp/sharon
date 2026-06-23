/**
 * 内置技能集合
 * 提供 Sharon 默认可用的技能
 *
 * 技能列表：
 * 1. code-review - 代码审查
 * 2. git-commit - Git 提交
 * 3. explain-code - 代码解释
 * 4. debug - 调试助手
 * 5. test-gen - 测试生成
 *
 * @module core/bundled-skills
 */

import type { SkillDefinition, SkillResult } from '../types/skill.js';
import { getSkillManager } from './skill-manager.js';

/**
 * 代码审查技能
 * 分析代码质量、潜在问题和改进建议
 */
export const codeReviewSkill: SkillDefinition = {
  name: 'code-review',
  description: 'Review code for quality, bugs, and improvements. Analyzes the specified file or code snippet.',
  aliases: ['review', 'cr'],
  argumentHint: '[file_path | "clipboard"]',
  whenToUse: 'User asks to review, check, or analyze code quality or find bugs',
  userInvocable: true,

  async execute(args: string, context): Promise<SkillResult> {
    const target = args.trim() || 'current file';

    return {
      success: true,
      message: `I'll review the ${target === 'clipboard' ? 'code in clipboard' : `file: ${target}`}. Let me read it first.`,
      followUpActions: [
        {
          type: 'tool_call' as const,
          name: 'read_file',
          args: { path: target !== 'clipboard' ? target : (context.workspaceDir || '.') + '/tmp/clipboard.txt' },
        },
      ],
    };
  },
};

/**
 * Git 提交技能
 * 自动生成规范的 Git 提交信息
 */
export const gitCommitSkill: SkillDefinition = {
  name: 'git-commit',
  description: 'Create a well-formatted git commit with conventional commit message. Stages changes and commits.',
  aliases: ['commit', 'gc'],
  argumentHint: '[commit_type] [description]',
  whenToUse: 'User wants to commit changes to git repository',
  userInvocable: true,

  async execute(args: string): Promise<SkillResult> {
    const parts = args.trim().split(/\s+/);
    const type = parts[0] || 'feat';
    const description = parts.slice(1).join(' ') || 'update';

    const validTypes = ['feat', 'fix', 'docs', 'style', 'refactor', 'test', 'chore', 'perf', 'ci', 'build'];
    const commitType = validTypes.includes(type) ? type : 'feat';
    const commitDesc = validTypes.includes(type) ? description : args.trim() || 'update';

    return {
      success: true,
      output: `${commitType}: ${commitDesc}`,
      message: `Creating git commit with message: "${commitType}: ${commitDesc}"`,
      followUpActions: [
        { type: 'tool_call' as const, name: 'execute_shell_command', args: { command: 'git add -A' } },
        { type: 'tool_call' as const, name: 'execute_shell_command', args: { command: `git commit -m "${commitType}: ${commitDesc}"` } },
      ],
    };
  },
};

/**
 * 代码解释技能
 * 详细解释代码的功能和原理
 */
export const explainCodeSkill: SkillDefinition = {
  name: 'explain',
  description: 'Explain code in detail, covering what it does, how it works, and why it\'s written that way.',
  aliases: ['explain-code', 'how', 'wtf'],
  argumentHint: '[file_path | line_range]',
  whenToUse: 'User asks what code does, how it works, or wants to understand implementation details',
  userInvocable: true,

  async execute(args: string, context): Promise<SkillResult> {
    const target = args.trim() || 'selected code';

    return {
      success: true,
      message: `I'll explain the ${target} for you. Let me read it first.`,
      followUpActions: [
        {
          type: 'tool_call' as const,
          name: 'read_file',
          args: { path: target.includes('.') ? target : ((context.workspaceDir || '.') + '/' + target) },
        },
      ],
    };
  },
};

/**
 * 调试助手技能
 * 系统化地帮助诊断和修复问题
 */
export const debugSkill: SkillDefinition = {
  name: 'debug',
  description: 'Debug helper that systematically diagnoses issues, checks logs, and suggests fixes.',
  aliases: ['debugger', 'fix', 'diagnose'],
  argumentHint: '[issue_description]',
  whenToUse: 'Something is broken, not working as expected, or producing errors',
  userInvocable: true,

  async execute(args: string): Promise<SkillResult> {
    const issue = args.trim() || 'unknown issue';

    return {
      success: true,
      output: `## Debug Plan for: "${issue}"\n\n` +
        `1. **Reproduce** - Understand the exact steps to reproduce\n` +
        `2. **Gather Info** - Check logs, error messages, environment\n` +
        `3. **Analyze** - Identify root cause\n` +
        `4. **Fix** - Implement solution\n` +
        `5. **Verify** - Confirm the fix works`,
      message: `Let's debug this issue systematically: "${issue}". I'll start by gathering information.`,
    };
  },
};

/**
 * 测试生成技能
 * 自动为代码生成单元测试
 */
export const testGenSkill: SkillDefinition = {
  name: 'test',
  description: 'Generate unit tests for the specified code or file using appropriate testing framework.',
  aliases: ['test-gen', 'spec', 'tests'],
  argumentHint: '[file_path | function_name]',
  whenToUse: 'User wants tests generated for their code',
  userInvocable: true,

  async execute(args: string, context): Promise<SkillResult> {
    const target = args.trim() || 'current file';

    return {
      success: true,
      message: `Generating tests for: ${target}`,
      followUpActions: [
        {
          type: 'tool_call' as const,
          name: 'read_file',
          args: { path: target.includes('.') ? target : ((context.workspaceDir || '.') + '/' + target) },
        },
      ],
    };
  },
};

/**
 * 搜索增强技能
 * 使用多种搜索方式查找信息
 */
export const searchSkill: SkillDefinition = {
  name: 'search',
  description: 'Enhanced search across web, files, and codebase with smart query optimization.',
  aliases: ['find', 'lookup', 'research'],
  argumentHint: '<query>',
  whenToUse: 'User needs to find information, documentation, or answers',
  userInvocable: true,

  async execute(args: string): Promise<SkillResult> {
    const query = args.trim();

    if (!query) {
      return { success: false, error: 'Search query is required' };
    }

    return {
      success: true,
      message: `Searching for: "${query}". I'll use multiple sources to find the best results.`,
      followUpActions: [
        { type: 'tool_call' as const, name: 'web_search', args: { query, max_results: 5 } },
      ],
    };
  },
};

/**
 * 文件操作技能
 * 批量文件操作（创建、移动、重命名等）
 */
export const fileOpsSkill: SkillDefinition = {
  name: 'fileops',
  description: 'Perform batch file operations like create, move, rename, delete with safety checks.',
  aliases: ['files', 'fmv', 'fop'],
  argumentHint: '<operation> <args...>',
  whenToUse: 'User needs to create, organize, rename, or manage multiple files',
  userInvocable: true,
  allowedTools: ['execute_shell_command', 'list_directory', 'read_file', 'write_file'],

  async execute(args: string): Promise<SkillResult> {
    const parts = args.trim().split(/\s+/);
    const operation = parts[0]?.toLowerCase();

    const operations = ['create', 'move', 'rename', 'delete', 'copy', 'mkdir'];

    if (!operation || !operations.includes(operation)) {
      return {
        success: false,
        error: `Invalid operation. Use one of: ${operations.join(', ')}`,
        output: `Available operations:\n` +
          `- create <path> <content>\n` +
          `- move <source> <destination>\n` +
          `- rename <old> <new>\n` +
          `- delete <path>\n` +
          `- copy <source> <destination>\n` +
          `- mkdir <path>`,
      };
    }

    return {
      success: true,
      message: `Executing file operation: ${operation} ${parts.slice(1).join(' ')}`,
      followUpActions: [
        { type: 'tool_call' as const, name: 'execute_shell_command', args: { command: args.trim() } },
      ],
    };
  },
};

/**
 * 注册所有内置技能到 SkillManager
 */
export function registerBundledSkills(): void {
  const manager = getSkillManager();

  const skills: SkillDefinition[] = [
    codeReviewSkill,
    gitCommitSkill,
    explainCodeSkill,
    debugSkill,
    testGenSkill,
    searchSkill,
    fileOpsSkill,
  ];

  for (const skill of skills) {
    try {
      manager.register(skill, 'builtin');
    } catch {
      // 忽略重复注册错误
    }
  }
}

export default registerBundledSkills;
