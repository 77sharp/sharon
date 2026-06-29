/**
 * Skill 管理器模块
 * 管理技能的注册、查找、执行和生命周期
 *
 * 设计理念：
 * - 参考 Claude Code 的 bundled skills 模式
 * - 支持内置技能、用户自定义技能和插件技能
 * - 提供统一的注册和执行接口
 * - 支持别名系统和动态启用/禁用
 *
 * @module core/skill-manager
 */

import type {
  SkillDefinition,
  SkillEntry,
  SkillContext,
  SkillResult,
  SkillSnapshot,
} from '../types/skill.js';

export class SkillManager {
  /** 已注册的技能映射 (name -> entry) */
  private skills: Map<string, SkillEntry> = new Map();
  
  /** 别名到名称的映射 */
  private aliasMap: Map<string, string> = new Map();

  /**
   * 注册一个新技能
   *
   * @param definition - 技能定义
   * @param source - 技能来源（默认 'builtin'）
   * @throws 如果同名技能已存在
   */
  register(definition: SkillDefinition, source: SkillEntry['source'] = 'builtin'): void {
    const name = definition.name.toLowerCase();

    if (this.skills.has(name)) {
      throw new Error(`Skill '${name}' is already registered`);
    }

    const entry: SkillEntry = {
      definition,
      source,
      registeredAt: new Date(),
      callCount: 0,
    };

    this.skills.set(name, entry);

    // 注册别名
    if (definition.aliases) {
      for (const alias of definition.aliases) {
        this.aliasMap.set(alias.toLowerCase(), name);
      }
    }
  }

  /**
   * 注销一个技能
   *
   * @param name - 技能名称或别名
   * @returns 是否成功注销
   */
  unregister(name: string): boolean {
    const normalizedName = name.toLowerCase();
    const resolvedName = this.resolveName(normalizedName);
    
    if (!resolvedName || !this.skills.has(resolvedName)) {
      return false;
    }

    const entry = this.skills.get(resolvedName)!;

    // 清理别名映射
    if (entry.definition.aliases) {
      for (const alias of entry.definition.aliases) {
        this.aliasMap.delete(alias.toLowerCase());
      }
    }

    // 也删除名称本身的别名（如果被其他地方引用）
    this.aliasMap.delete(resolvedName);

    return this.skills.delete(resolvedName);
  }

  /**
   * 解析名称或别名为实际的技能名称
   */
  resolveName(nameOrAlias: string): string | null {
    const normalized = nameOrAlias.toLowerCase();

    // 直接匹配
    if (this.skills.has(normalized)) {
      return normalized;
    }

    // 通过别名查找
    return this.aliasMap.get(normalized) ?? null;
  }

  /**
   * 获取技能定义
   */
  get(name: string): SkillDefinition | undefined {
    const resolvedName = this.resolveName(name);
    return resolvedName ? this.skills.get(resolvedName)?.definition : undefined;
  }

  /**
   * 检查技能是否存在
   */
  has(name: string): boolean {
    return this.resolveName(name) !== null;
  }

  /**
   * 执行一个技能
   *
   * @param name - 技能名称或别名
   * @param args - 参数字符串
   * @param context - 执行上下文
   * @returns 技能执行结果
   */
  async execute(
    name: string,
    args: string,
    context: SkillContext
  ): Promise<SkillResult> {
    const resolvedName = this.resolveName(name);

    if (!resolvedName) {
      return {
        success: false,
        error: `Skill '${name}' not found`,
      };
    }

    const entry = this.skills.get(resolvedName)!;

    // 检查是否启用
    if (entry.definition.isEnabled && !entry.definition.isEnabled()) {
      return {
        success: false,
        error: `Skill '${name}' is currently disabled`,
      };
    }

    try {
      // 更新调用计数
      entry.callCount++;

      // 执行技能
      const result = await entry.definition.execute(args, context);

      return result;
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * 获取所有已注册的技能列表
   */
  getAll(): SkillDefinition[] {
    return Array.from(this.skills.values()).map((entry) => entry.definition);
  }

  /**
   * 获取所有可由用户调用的技能
   */
  getUserInvocableSkills(): SkillDefinition[] {
    return this.getAll().filter(
      (skill) => skill.userInvocable !== false && (!skill.isEnabled || skill.isEnabled())
    );
  }

  /**
   * 获取技能快照（用于显示/持久化）
   */
  getSnapshots(): SkillSnapshot[] {
    return Array.from(this.skills.values()).map((entry) => ({
      name: entry.definition.name,
      description: entry.definition.description,
      aliases: entry.definition.aliases ?? [],
      source: entry.source,
      enabled: !entry.definition.isEnabled || entry.definition.isEnabled(),
      callCount: entry.callCount,
    }));
  }

  /**
   * 获取技能数量
   */
  get count(): number {
    return this.skills.size;
  }

  /**
   * 清空所有技能（用于测试）
   */
  clear(): void {
    this.skills.clear();
    this.aliasMap.clear();
  }

  /**
   * 构建技能列表的提示词文本
   * 用于注入到系统提示中，让 AI 了解可用技能
   */
  buildSkillsPrompt(): string {
    const userSkills = this.getUserInvocableSkills();

    if (userSkills.length === 0) {
      return '';
    }

    const lines: string[] = [
      '# Available Skills',
      '',
      'You can use these special skills to accomplish specific tasks:',
      '',
    ];

    for (const skill of userSkills) {
      lines.push(`- **/${skill.name}**${skill.argumentHint ? ` ${skill.argumentHint}` : ''}: ${skill.description}`);

      if (skill.whenToUse) {
        lines.push(`  - When to use: ${skill.whenToUse}`);
      }

      if (skill.aliases && skill.aliases.length > 0) {
        lines.push(`  - Aliases: /${skill.aliases.join(', /')}`);
      }
    }

    lines.push('');
    lines.push('To use a skill, include the command in your response:');
    lines.push('```');
    lines.push('/skill-name [arguments]');
    lines.push('```');

    return lines.join('\n');
  }
}

/** 全局单例实例 */
let globalInstance: SkillManager | null = null;

/**
 * 获取全局 SkillManager 实例
 */
export function getSkillManager(): SkillManager {
  if (!globalInstance) {
    globalInstance = new SkillManager();
  }
  return globalInstance;
}

export default SkillManager;
