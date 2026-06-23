/**
 * Skill 类型定义
 * 
 * 定义了 Sharon 中 Skill 的标准接口和类型
 * 
 * 设计参考：
 * - Claude Code: BundledSkillDefinition, Command 类型
 * - OpenClaw: SkillEntry, SkillCommandSpec, SkillSnapshot
 *
 * @module types/skill
 */

import type { ToolResult } from './agent.js';

/**
 * Skill 定义接口
 * 每个 Skill 必须实现此接口才能被注册到系统中
 */
export interface SkillDefinition {
  /** 唯一标识符，用于调用（如 'code-review', 'git-commit'） */
  name: string;
  
  /** 简短描述，告诉 AI 和用户这个技能做什么 */
  description: string;
  
  /** 可选的别名列表，用于多种方式调用 */
  aliases?: string[];
  
  /** 参数提示，显示在帮助信息中 */
  argumentHint?: string;
  
  /** 使用场景说明，帮助 AI 决定何时使用此技能 */
  whenToUse?: string;
  
  /** 此技能允许使用的工具白名单（空表示允许所有工具） */
  allowedTools?: string[];
  
  /** 是否允许用户通过 /skill-name 命令直接调用 */
  userInvocable?: boolean;
  
  /** 是否启用此技能（动态控制） */
  isEnabled?: () => boolean;
  
  /**
   * 执行技能的核心函数
   * 
   * @param args - 用户传入的参数字符串
   * @param context - 技能执行上下文，包含工具、会话等信息
   * @returns 技能执行结果或错误信息
   */
  execute: (
    args: string,
    context: SkillContext
  ) => Promise<SkillResult>;
}

/**
 * 技能执行上下文
 * 提供技能执行时所需的环境和工具访问能力
 */
export interface SkillContext {
  /** 当前工作目录 */
  workspaceDir?: string;
  
  /** 可用的工具名称列表 */
  availableTools: string[];
  
  /**
   * 调用工具的能力
   * @param name - 工具名称
   * @param args - 工具参数
   * @returns 工具执行结果
   */
  callTool: (name: string, args: Record<string, unknown>) => Promise<ToolResult>;
}

/**
 * 技能执行结果
 */
export type SkillResult = {
  /** 是否成功 */
  success: boolean;
  /** 输出内容（文本、指令等） */
  output?: string;
  /** 错误信息（如果失败） */
  error?: string;
  /** 生成的消息/回复（可选） */
  message?: string;
  /** 需要执行的后续操作 */
  followUpActions?: Array<{
    type: 'tool_call' | 'message' | 'skill';
    name: string;
    args?: Record<string, unknown>;
    content?: string;
  }>;
};

/**
 * 注册的技能条目
 * 包含定义和元数据
 */
export interface SkillEntry {
  /** 技能定义 */
  definition: SkillDefinition;
  /** 注册来源 ('builtin' | 'user' | 'plugin') */
  source: 'builtin' | 'user' | 'plugin';
  /** 注册时间戳 */
  registeredAt: Date;
  /** 调用次数统计 */
  callCount: number;
}

/**
 * Skill 快照
 * 用于持久化或传输技能状态
 */
export interface SkillSnapshot {
  name: string;
  description: string;
  aliases: string[];
  source: SkillEntry['source'];
  enabled: boolean;
  callCount: number;
}
