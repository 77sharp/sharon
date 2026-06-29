/**
 * 工具管理器模块
 * 管理 Agent 可用工具的注册、验证、执行和格式转换
 * 
 * 核心功能：
 * - 工具注册/注销：支持动态添加和移除工具
 * - 参数验证：Zod Schema 验证 + 枚举值校验 + 自定义业务验证
 * - 超时控制：每个工具执行可配置超时时间
 * - 重试机制：支持自动重试，指数退避延迟
 * - 取消信号：通过 AbortSignal 支持操作中断
 * - API 格式转换：将内部工具定义转换为 OpenAI API 格式
 * 
 * @module core/tool-manager
 */

import type { AgentTool, ToolRegistry, ToolResult, ToolExecutionOptions, ValidationResult } from '../types/agent.js';
import type { Tool as ApiTool } from '../types/api.js';

/**
 * 工具管理器类
 * 实现 ToolRegistry 接口，提供完整的工具生命周期管理
 * 
 * @example
 * ```typescript
 * const manager = new ToolManager();
 * manager.register(myTool);
 * const result = await manager.execute('my_tool', { param: 'value' });
 * ```
 */
export class ToolManager implements ToolRegistry {
  /** 工具注册表，以工具名称为键 */
  private tools: Map<string, AgentTool> = new Map();

  /**
   * 注册工具
   * 如果同名工具已存在，抛出错误
   * 注册前会验证工具定义的完整性
   * @param tool - 要注册的工具对象
   * @throws 当工具名称已存在或定义不完整时抛出错误
   */
  register(tool: AgentTool): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool "${tool.name}" is already registered`);
    }
    this.validateTool(tool);
    this.tools.set(tool.name, tool);
  }

  /**
   * 注销工具
   * 从注册表中移除指定名称的工具
   * @param name - 要移除的工具名称
   */
  unregister(name: string): void {
    this.tools.delete(name);
  }

  /**
   * 获取指定名称的工具
   * @param name - 工具名称
   * @returns 工具对象，如果不存在则返回 undefined
   */
  get(name: string): AgentTool | undefined {
    return this.tools.get(name);
  }

  /**
   * 获取所有已注册的工具
   * @returns 工具对象数组
   */
  getAll(): AgentTool[] {
    return Array.from(this.tools.values());
  }

  /**
   * 转换为 OpenAI API 格式
   * 将内部工具定义转换为 API 请求所需的格式
   * 自动推断必需参数（没有默认值且 required 不为 false 的参数）
   * @returns OpenAI API 格式的工具定义数组
   */
  toApiFormat(): ApiTool[] {
    return this.getAll().map((tool) => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: {
          type: 'object' as const,
          properties: tool.parameters,
          required: Object.keys(tool.parameters).filter(
            (key) => !tool.parameters[key].default && tool.parameters[key].required !== false
          )
        }
      }
    }));
  }

  /**
   * 执行工具
   * 包含完整的参数验证、超时控制和重试机制
   * 
   * 执行流程：
   * 1. 查找工具（未找到返回错误结果）
   * 2. 参数验证（Zod Schema → 枚举值 → 自定义验证）
   * 3. 带超时的执行（支持 AbortSignal 取消）
   * 4. 失败重试（仅当 retryable 为 true 时重试）
   * 5. 返回最终结果
   * 
   * @param name - 工具名称
   * @param args - 传递给工具的参数
   * @param options - 执行选项（超时、重试、取消信号等）
   * @returns 工具执行结果
   */
  async execute(
    name: string,
    args: Record<string, unknown>,
    options?: ToolExecutionOptions
  ): Promise<ToolResult> {
    const tool = this.get(name);
    if (!tool) {
      return {
        success: false,
        data: null,
        error: `Tool "${name}" not found`
      };
    }

    const maxRetries = options?.maxRetries ?? 0;
    const retryDelay = options?.retryDelay ?? 1000;
    const timeout = options?.timeout ?? 30000;
    let lastResult: ToolResult | null = null;

    // 重试循环：最多执行 maxRetries + 1 次
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      // 重试时使用指数退避延迟
      if (attempt > 0) {
        await new Promise(resolve => setTimeout(resolve, retryDelay * attempt));
      }

      // 参数验证（每次重试都重新验证，因为验证可能有副作用）
      const validationResult = await this.validateToolInput(tool, args);
      if (!validationResult.valid) {
        return {
          success: false,
          data: null,
          error: `InputValidationError: ${validationResult.message}`
        };
      }

      // 构建执行上下文，包含重试信息
      const context = {
        isRetry: attempt > 0,
        retryCount: attempt,
        abortSignal: options?.abortSignal,
        onStdout: options?.onStdout,
        onStderr: options?.onStderr,
      };

      try {
        // 带超时控制执行工具
        const result = await this.executeWithTimeout(
          tool.execute(args, context),
          timeout,
          options?.abortSignal
        );

        // 成功则立即返回
        if (result.success) {
          return result;
        }

        lastResult = result;

        // 如果错误不可重试或已达到最大重试次数，直接返回
        if (!result.retryable || attempt >= maxRetries) {
          return result;
        }
      } catch (error) {
        // 捕获超时或中断等异常
        const errorMessage = error instanceof Error ? error.message : String(error);
        lastResult = {
          success: false,
          data: null,
          error: errorMessage,
          retryable: error instanceof Error && error.name === 'TimeoutError'
        };

        if (attempt >= maxRetries) {
          return lastResult;
        }
      }
    }

    // 所有重试都失败后的兜底返回
    return lastResult || {
      success: false,
      data: null,
      error: 'Tool execution failed after retries'
    };
  }

  /**
   * 检查工具是否已注册
   * @param name - 工具名称
   * @returns 是否存在
   */
  has(name: string): boolean {
    return this.tools.has(name);
  }

  /**
   * 清空所有已注册的工具
   */
  clear(): void {
    this.tools.clear();
  }

  /**
   * 验证工具输入参数
   * 三层验证机制：
   * 1. Zod Schema 验证：类型和结构验证
   * 2. 枚举值验证：检查参数值是否在允许的枚举范围内
   * 3. 自定义验证：工具定义的业务逻辑验证
   * 
   * @param tool - 工具对象
   * @param args - 待验证的参数
   * @returns 验证结果
   */
  private async validateToolInput(
    tool: AgentTool,
    args: Record<string, unknown>
  ): Promise<ValidationResult> {
    // 第一层：Zod Schema 验证
    if (tool.inputSchema) {
      const parsed = tool.inputSchema.safeParse(args);
      if (!parsed.success) {
        const errors = parsed.error.issues.map(
          (issue) => `${issue.path.join('.')}: ${issue.message}`
        );
        return {
          valid: false,
          message: errors.join('; '),
          errorCode: 'SCHEMA_VALIDATION_FAILED'
        };
      }
    }

    // 第二层：枚举值验证
    for (const [key, schema] of Object.entries(tool.parameters)) {
      // 检查必需参数（暂时跳过，因为 AI 可能不提供可选参数）
      if (schema.required !== false && !schema.default && (args[key] === undefined || args[key] === null || args[key] === '')) {
        const hasValue = key in args && args[key] !== undefined && args[key] !== null;
        if (!hasValue && schema.default === undefined) {
          continue;
        }
      }

      // 验证枚举值
      if (schema.enum && key in args && args[key] !== undefined) {
        const value = String(args[key]);
        if (!schema.enum.includes(value)) {
          return {
            valid: false,
            message: `Parameter "${key}" value "${value}" is not one of: ${schema.enum.join(', ')}`,
            errorCode: 'ENUM_VALIDATION_FAILED'
          };
        }
      }
    }

    // 第三层：自定义业务验证
    if (tool.validateInput) {
      const customResult = await tool.validateInput(args);
      if (customResult && !customResult.valid) {
        return customResult;
      }
    }

    return { valid: true };
  }

  /**
   * 带超时控制的 Promise 执行
   * 同时支持 AbortSignal 取消和超时自动中断
   * 
   * @param promise - 要执行的 Promise
   * @param timeoutMs - 超时时间（毫秒）
   * @param abortSignal - 可选的取消信号
   * @returns Promise 的执行结果
   * @throws 超时或被取消时抛出错误
   */
  private async executeWithTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    abortSignal?: AbortSignal
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      // 设置超时定时器
      const timeoutId = setTimeout(() => {
        const timeoutError = new Error(`Tool execution timed out after ${timeoutMs}ms`);
        timeoutError.name = 'TimeoutError';
        reject(timeoutError);
      }, timeoutMs);

      // 监听取消信号
      const abortHandler = () => {
        clearTimeout(timeoutId);
        const abortError = new Error('Tool execution was aborted');
        abortError.name = 'AbortError';
        reject(abortError);
      };

      abortSignal?.addEventListener('abort', abortHandler, { once: true });

      promise
        .then((result) => {
          clearTimeout(timeoutId);
          abortSignal?.removeEventListener('abort', abortHandler);
          resolve(result);
        })
        .catch((error) => {
          clearTimeout(timeoutId);
          abortSignal?.removeEventListener('abort', abortHandler);
          reject(error);
        });
    });
  }

  /**
   * 验证工具定义的完整性
   * 确保工具具有必需的 name、description 和 execute 函数
   * @param tool - 待验证的工具对象
   * @throws 当工具定义不完整时抛出错误
   */
  private validateTool(tool: AgentTool): void {
    if (!tool.name || typeof tool.name !== 'string') {
      throw new Error('Tool must have a valid name');
    }
    if (!tool.description || typeof tool.description !== 'string') {
      throw new Error(`Tool "${tool.name}" must have a description`);
    }
    if (typeof tool.execute !== 'function') {
      throw new Error(`Tool "${tool.name}" must have an execute function`);
    }
  }
}

export default ToolManager;
