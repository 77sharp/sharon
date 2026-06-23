/**
 * 规划/任务管理工具模块
 * 提供 AI Agent 可调用的任务规划和追踪工具
 * 
 * 工具列表：
 * - task_create: 创建新任务，指定内容和优先级
 * - task_update: 更新任务状态（pending → in_progress → completed/failed）
 * - task_list: 列出任务，可按状态筛选
 * - task_remove: 删除指定任务
 * 
 * 任务状态生命周期：
 *   pending → in_progress → completed
 *                       └→ failed
 * 
 * 任务优先级：high > medium > low
 * 
 * 设计参考：
 * - Claude Code: 任务分解和追踪
 * - OpenClaw: 任务管理工具
 * 
 * @module core/planning-tools
 */

import type { AgentTool, ToolResult, TaskItem, TaskItemStatus, TaskItemPriority } from '../types/agent.js';
import { randomUUID } from 'node:crypto';

/**
 * 任务管理器类
 * 管理任务的创建、更新、查询和删除
 * 任务按优先级排序（high > medium > low）
 * 
 * @example
 * ```typescript
 * const manager = new TaskManager();
 * const task = manager.create('实现用户登录功能', 'high');
 * manager.update(task.id, { status: 'in_progress' });
 * manager.update(task.id, { status: 'completed' });
 * console.log(manager.getSummary());
 * ```
 */
class TaskManager {
  /** 任务映射表，以任务 ID 为键 */
  private tasks: Map<string, TaskItem> = new Map();

  /**
   * 创建新任务
   * @param content - 任务内容描述
   * @param priority - 任务优先级，默认为 medium
   * @returns 创建的任务对象
   */
  create(content: string, priority: TaskItemPriority = 'medium'): TaskItem {
    const task: TaskItem = {
      id: `task_${randomUUID().slice(0, 8)}`,
      content,
      status: 'pending',
      priority,
      createdAt: new Date()
    };
    this.tasks.set(task.id, task);
    return task;
  }

  /**
   * 更新任务
   * 支持更新状态、内容和优先级
   * 当状态更新为 completed 时，自动记录完成时间
   * @param id - 任务 ID
   * @param updates - 要更新的字段
   * @returns 更新后的任务对象，如果任务不存在则返回 null
   */
  update(id: string, updates: Partial<Pick<TaskItem, 'status' | 'content' | 'priority'>>): TaskItem | null {
    const task = this.tasks.get(id);
    if (!task) return null;

    // 更新状态，完成时记录时间
    if (updates.status) {
      task.status = updates.status;
      if (updates.status === 'completed') {
        task.completedAt = new Date();
      }
    }
    if (updates.content) {
      task.content = updates.content;
    }
    if (updates.priority) {
      task.priority = updates.priority;
    }

    return task;
  }

  /**
   * 获取指定任务
   * @param id - 任务 ID
   * @returns 任务对象，不存在则返回 null
   */
  get(id: string): TaskItem | null {
    return this.tasks.get(id) ?? null;
  }

  /**
   * 列出任务
   * 可按状态和优先级筛选，结果按优先级排序
   * @param filter - 筛选条件（可选）
   * @returns 排序后的任务数组
   */
  list(filter?: { status?: TaskItemStatus; priority?: TaskItemPriority }): TaskItem[] {
    let tasks = Array.from(this.tasks.values());
    if (filter?.status) {
      tasks = tasks.filter(t => t.status === filter.status);
    }
    if (filter?.priority) {
      tasks = tasks.filter(t => t.priority === filter.priority);
    }
    // 按优先级排序：high(0) > medium(1) > low(2)
    return tasks.sort((a, b) => {
      const priorityOrder = { high: 0, medium: 1, low: 2 };
      return priorityOrder[a.priority] - priorityOrder[b.priority];
    });
  }

  /**
   * 删除任务
   * @param id - 任务 ID
   * @returns 是否成功删除
   */
  remove(id: string): boolean {
    return this.tasks.delete(id);
  }

  /**
   * 清空所有任务
   */
  clear(): void {
    this.tasks.clear();
  }

  /**
   * 获取任务摘要
   * 生成格式化的任务列表文本，按状态分组
   * 用于注入系统提示词，让 AI 了解当前任务状态
   * @returns 格式化的任务摘要字符串
   */
  getSummary(): string {
    const tasks = this.list();
    if (tasks.length === 0) return 'No tasks.';

    // 按状态分组
    const byStatus = {
      pending: tasks.filter(t => t.status === 'pending'),
      in_progress: tasks.filter(t => t.status === 'in_progress'),
      completed: tasks.filter(t => t.status === 'completed'),
      failed: tasks.filter(t => t.status === 'failed'),
    };

    const lines: string[] = [];
    lines.push(`Tasks: ${tasks.length} total`);

    // 进行中的任务（最重要，优先展示）
    if (byStatus.in_progress.length > 0) {
      lines.push(`\nIn Progress:`);
      for (const t of byStatus.in_progress) {
        lines.push(`  🔄 [${t.id}] ${t.content} (${t.priority})`);
      }
    }

    // 待处理的任务
    if (byStatus.pending.length > 0) {
      lines.push(`\nPending:`);
      for (const t of byStatus.pending) {
        lines.push(`  ⏳ [${t.id}] ${t.content} (${t.priority})`);
      }
    }

    // 已完成的任务（仅显示数量）
    if (byStatus.completed.length > 0) {
      lines.push(`\nCompleted: ${byStatus.completed.length}`);
    }

    // 失败的任务
    if (byStatus.failed.length > 0) {
      lines.push(`\nFailed:`);
      for (const t of byStatus.failed) {
        lines.push(`  ❌ [${t.id}] ${t.content}`);
      }
    }

    return lines.join('\n');
  }
}

/** 全局任务管理器单例 */
const taskManager = new TaskManager();

/**
 * 创建规划工具集
 * 返回包含所有任务管理工具的记录
 * 每个工具都符合 AgentTool 接口，可注册到 ToolManager
 * 
 * @returns 工具名称到工具对象的映射
 */
export function createPlanningTools(): Record<string, AgentTool> {
  return {
    /** 任务创建工具 */
    taskCreate: {
      name: 'task_create',
      description:
        'Create a new task in the task list. Use this for complex multi-step tasks to track progress. ' +
        'Each task should be a specific, actionable step. Create tasks before starting work.',
      parameters: {
        content: {
          type: 'string',
          description: 'Description of the task to complete',
          required: true
        },
        priority: {
          type: 'string',
          description: 'Task priority level',
          enum: ['high', 'medium', 'low'],
          default: 'medium'
        }
      },
      async execute(args: Record<string, unknown>): Promise<ToolResult> {
        const content = String(args.content ?? '');
        const priority = String(args.priority ?? 'medium') as TaskItemPriority;

        // 验证任务内容非空
        if (!content || content.trim().length === 0) {
          return { success: false, data: null, error: 'Task content cannot be empty' };
        }

        // 验证优先级枚举值
        const validPriorities = ['high', 'medium', 'low'];
        if (!validPriorities.includes(priority)) {
          return { success: false, data: null, error: `Invalid priority: ${priority}. Must be one of: ${validPriorities.join(', ')}` };
        }

        const task = taskManager.create(content, priority);
        return {
          success: true,
          data: `Task created: [${task.id}] ${task.content} (${task.priority})`
        };
      }
    },

    /** 任务状态更新工具 */
    taskUpdate: {
      name: 'task_update',
      description:
        'Update the status of an existing task. Mark tasks as in_progress before starting work, ' +
        'completed when done, or failed if an error occurs. Only one task should be in_progress at a time.',
      parameters: {
        id: {
          type: 'string',
          description: 'The task ID to update',
          required: true
        },
        status: {
          type: 'string',
          description: 'New status for the task',
          enum: ['pending', 'in_progress', 'completed', 'failed'],
          required: true
        }
      },
      async execute(args: Record<string, unknown>): Promise<ToolResult> {
        const id = String(args.id ?? '');
        const status = String(args.status ?? '') as TaskItemStatus;

        if (!id) {
          return { success: false, data: null, error: 'Task ID is required' };
        }

        // 验证状态枚举值
        const validStatuses = ['pending', 'in_progress', 'completed', 'failed'];
        if (!validStatuses.includes(status)) {
          return { success: false, data: null, error: `Invalid status: ${status}. Must be one of: ${validStatuses.join(', ')}` };
        }

        const task = taskManager.update(id, { status });
        if (!task) {
          return { success: false, data: null, error: `Task not found: ${id}` };
        }

        // 状态对应的 emoji 标识
        const statusEmoji: Record<string, string> = {
          pending: '⏳',
          in_progress: '🔄',
          completed: '✅',
          failed: '❌'
        };

        return {
          success: true,
          data: `Task updated: [${task.id}] ${task.content} → ${statusEmoji[status] || status} ${status}`
        };
      }
    },

    /** 任务列表查询工具 */
    taskList: {
      name: 'task_list',
      description:
        'List all tasks in the task list with their current status. ' +
        'Use this to review progress and plan next steps.',
      parameters: {
        status: {
          type: 'string',
          description: 'Filter by status (optional)',
          enum: ['pending', 'in_progress', 'completed', 'failed']
        }
      },
      async execute(args: Record<string, unknown>): Promise<ToolResult> {
        const status = args.status ? String(args.status) as TaskItemStatus : undefined;
        const tasks = taskManager.list(status ? { status } : undefined);

        if (tasks.length === 0) {
          return { success: true, data: 'No tasks found.' };
        }

        const statusEmoji: Record<string, string> = {
          pending: '⏳',
          in_progress: '🔄',
          completed: '✅',
          failed: '❌'
        };

        const lines = tasks.map(t => {
          return `${statusEmoji[t.status] || '•'} [${t.id}] ${t.content} (${t.priority})`;
        });

        return {
          success: true,
          data: lines.join('\n')
        };
      }
    },

    /** 任务删除工具 */
    taskRemove: {
      name: 'task_remove',
      description: 'Remove a task from the task list by ID.',
      parameters: {
        id: {
          type: 'string',
          description: 'The task ID to remove',
          required: true
        }
      },
      async execute(args: Record<string, unknown>): Promise<ToolResult> {
        const id = String(args.id ?? '');
        if (!id) {
          return { success: false, data: null, error: 'Task ID is required' };
        }

        const removed = taskManager.remove(id);
        if (!removed) {
          return { success: false, data: null, error: `Task not found: ${id}` };
        }

        return { success: true, data: `Task removed: ${id}` };
      }
    }
  };
}

export { TaskManager };
export default createPlanningTools;
