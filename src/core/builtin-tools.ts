/**
 * 内置工具模块
 * 提供 Agent 默认可用的基础工具集
 * 
 * 工具列表：
 * 1. executeShellCommand - 执行 Shell 命令并返回输出
 * 2. getCurrentTime - 获取当前日期和时间
 * 3. readFile - 读取文件内容
 * 4. writeFile - 写入内容到文件
 * 5. listDirectory - 列出目录中的文件和子目录
 * 
 * 所有工具都遵循 AgentTool 接口，包含：
 * - name: 工具唯一标识符
 * - description: 功能描述（供 AI 理解何时使用）
 * - parameters: 参数定义（类型、描述、默认值、枚举值）
 * - execute: 执行逻辑（返回 ToolResult）
 * 
 * 错误处理约定：
 * - 所有工具的 execute 方法不抛出异常
 * - 错误通过 ToolResult.error 字段返回
 * - success: false 表示执行失败
 * 
 * @module core/builtin-tools
 */

import type { ToolResult, ToolExecutionContext } from '../types/agent.js';
import { spawn, exec } from 'node:child_process';

/**
 * 内置工具集合
 * 以对象形式组织，键为工具的逻辑名称，值为完整的工具定义
 * 
 * 使用方式：
 * ```typescript
 * import { builtInTools } from './builtin-tools.js';
 * 
 * // 注册所有内置工具到 Agent
 * Object.values(builtInTools).forEach(tool => agent.getTools().register(tool));
 * 
 * // 或选择性注册
 * agent.getTools().register(builtInTools.executeShellCommand);
 * ```
 */
export const builtInTools = {
  /**
   * Shell 命令执行工具
   * 允许 AI 执行系统命令并获取输出结果
   * 
   * 使用场景：
   * - 运行脚本或程序
   * - 查询系统信息（如磁盘空间、进程列表）
   * - 执行构建、测试等开发操作
   * - 安装依赖或管理包
   * 
   * 安全注意事项：
   * - 此工具具有完整的 Shell 访问权限
   * - 执行结果可能包含敏感信息
   * - 超时机制防止长时间运行的命令阻塞 Agent
   * - maxBuffer 限制输出大小，防止内存溢出
   */
  executeShellCommand: {
    name: 'execute_shell_command',
    description: 'Execute a shell command and return its output. Use this for system commands, file operations, downloading files (curl/wget to disk produces a file entity), creating directories (mkdir), running scripts, and any shell command. Use curl/wget for downloads — the result is a file. Use other commands (ls, cat, df) for general shell work — the result is a tool_result.',
    produces: ['tool_result', 'file'],
    consumes: ['user_input'],
    parameters: {
      /** 要执行的 Shell 命令字符串 */
      command: {
        type: 'string',
        description: 'The shell command to execute'
      },
      /** 命令超时时间（毫秒），超时后进程将被终止 */
      timeout: {
        type: 'number',
        description: 'Timeout in milliseconds (default: 30000)',
        default: 30000
      }
    },
    /**
     * 执行 Shell 命令
     * 
     * 执行流程：
     * 1. 验证命令参数非空
     * 2. 使用 execSync 同步执行命令
     * 3. 返回标准输出内容
     * 
     * 错误处理：
     * - 命令为空 → 返回错误
     * - 执行失败（非零退出码）→ 捕获异常并返回错误信息
     * - 超时 → 由 execSync 的 timeout 选项处理
     * 
     * @param args - 包含 command 和可选 timeout 的参数对象
     * @returns 命令输出或错误信息
     */
    async execute(args: Record<string, unknown>, context?: ToolExecutionContext): Promise<ToolResult> {
      try {
        const command = String(args.command ?? '');
        const timeout = args.timeout ? Number(args.timeout) : 30000;

        if (!command) {
          return { success: false, data: null, error: 'Command is required' };
        }

        return new Promise<ToolResult>((resolve) => {
          const childProcess = exec(command, {
            timeout,
            maxBuffer: 1024 * 1024
          }, (error: Error | null, stdout: string, stderr: string) => {
            if (error) {
              resolve({
                success: false,
                data: null,
                error: stderr.trim() || error.message
              });
            } else {
              resolve({
                success: true,
                data: stdout
              });
            }
          });

          if (childProcess.stdout) {
            childProcess.stdout.on('data', (data: Buffer | string) => {
              context?.onStdout?.(data.toString());
            });
          }

          if (childProcess.stderr) {
            childProcess.stderr.on('data', (data: Buffer | string) => {
              context?.onStderr?.(data.toString());
            });
          }
        });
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
   * 获取当前时间工具
   * 返回当前日期和时间，支持多种格式
   * 
   * 使用场景：
   * - 在回复中引用当前时间
   * - 计算时间差或截止日期
   * - 记录操作时间戳
   * 
   * 支持格式：
   * - iso: ISO 8601 格式（如 "2026-05-09T12:34:56.789Z"）
   * - unix: Unix 时间戳秒数（如 "1746789296"）
   * - locale: 本地化格式（如 "5/9/2026, 8:34:56 PM"）
   */
  getCurrentTime: {
    name: 'get_current_time',
    description: 'Get the current date and time',
    produces: ['tool_result'],
    consumes: ['user_input'],
    parameters: {
      /** 时间输出格式 */
      format: {
        type: 'string',
        description: 'Date format string (default: ISO format)',
        enum: ['iso', 'unix', 'locale'],
        default: 'iso'
      }
    },
    /**
     * 获取当前时间
     * 根据指定格式返回当前日期时间字符串
     * 
     * @param args - 包含可选 format 的参数对象
     * @returns 格式化的时间字符串
     */
    async execute(args: Record<string, unknown>): Promise<ToolResult> {
      const now = new Date();
      const format = String(args.format ?? 'iso');
      let result: string;

      switch (format) {
        case 'unix':
          result = Math.floor(now.getTime() / 1000).toString();
          break;
        case 'locale':
          result = now.toLocaleString();
          break;
        default:
          result = now.toISOString();
      }

      return {
        success: true,
        data: result
      };
    }
  },

  /**
   * 文件读取工具
   * 读取指定路径的文件内容并返回为字符串
   * 
   * 使用场景：
   * - 读取源代码文件
   * - 查看配置文件内容
   * - 读取日志文件
   * - 检查文件是否存在（通过成功/失败判断）
   * 
   * 支持的编码：
   * - 默认使用 utf-8
   * - 支持所有 Node.js BufferEncoding 类型
   */
  readFile: {
    name: 'read_file',
    description: 'Read the content of a file',
    produces: ['tool_result'],
    consumes: ['file'],
    parameters: {
      /** 要读取的文件路径（绝对路径或相对路径） */
      path: {
        type: 'string',
        description: 'Path to the file to read'
      },
      /** 文件编码，默认 utf-8 */
      encoding: {
        type: 'string',
        description: 'File encoding (default: utf-8)',
        default: 'utf-8'
      }
    },
    /**
     * 读取文件内容
     * 
     * 执行流程：
     * 1. 验证路径参数非空
     * 2. 动态导入 fs/promises 模块
     * 3. 使用指定编码读取文件
     * 4. 返回文件内容字符串
     * 
     * 错误处理：
     * - 路径为空 → 返回错误
     * - 文件不存在 → 捕获异常并返回错误
     * - 权限不足 → 捕获异常并返回错误
     * 
     * @param args - 包含 path 和可选 encoding 的参数对象
     * @returns 文件内容字符串或错误信息
     */
    async execute(args: Record<string, unknown>): Promise<ToolResult> {
      try {
        const fs = await import('node:fs/promises');
        const path = String(args.path ?? '');
        const encoding = (args.encoding ?? 'utf-8') as BufferEncoding;

        if (!path) {
          return { success: false, data: null, error: 'Path is required' };
        }

        const content = await fs.readFile(path, encoding);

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
   * 文件写入工具
   * 将内容写入指定路径的文件
   * 
   * 使用场景：
   * - 创建新文件
   * - 修改现有文件内容（覆盖写入）
   * - 生成代码文件
   * - 保存数据或配置
   * 
   * 注意事项：
   * - 采用覆盖写入模式，不会追加内容
   * - 如果文件不存在，会自动创建
   * - 如果父目录不存在，操作会失败
   */
  writeFile: {
    name: 'write_file',
    description: 'Write content to a file, creating it if it does not exist',
    produces: ['file'],
    consumes: ['user_input'],
    parameters: {
      /** 要写入的文件路径 */
      path: {
        type: 'string',
        description: 'Path to the file to write'
      },
      /** 要写入的文件内容 */
      content: {
        type: 'string',
        description: 'Content to write to the file'
      },
      /** 文件编码，默认 utf-8 */
      encoding: {
        type: 'string',
        description: 'File encoding (default: utf-8)',
        default: 'utf-8'
      }
    },
    /**
     * 写入文件内容
     * 
     * 执行流程：
     * 1. 验证路径参数非空
     * 2. 动态导入 fs/promises 模块
     * 3. 使用指定编码写入文件
     * 4. 返回成功消息
     * 
     * @param args - 包含 path、content 和可选 encoding 的参数对象
     * @returns 成功消息或错误信息
     */
    async execute(args: Record<string, unknown>): Promise<ToolResult> {
      try {
        const fs = await import('node:fs/promises');
        const path = String(args.path ?? '');
        const content = String(args.content ?? '');
        const encoding = (args.encoding ?? 'utf-8') as BufferEncoding;

        if (!path) {
          return { success: false, data: null, error: 'Path is required' };
        }

        await fs.writeFile(path, content, encoding);

        return {
          success: true,
          data: `File written successfully: ${path}`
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
   * 目录列表工具
   * 列出指定目录中的文件和子目录
   * 
   * 使用场景：
   * - 浏览项目文件结构
   * - 查找特定文件
   * - 了解目录内容
   * - 辅助文件路径构建
   * 
   * 返回格式：
   * 每个条目包含：
   * - name: 文件或目录名称
   * - type: "file" 或 "directory"
   */
  listDirectory: {
    name: 'list_directory',
    description: 'List files and directories in a path',
    produces: ['tool_result'],
    consumes: ['file'],
    parameters: {
      /** 要列出的目录路径，默认为当前目录 */
      path: {
        type: 'string',
        description: 'Path to list (default: current directory)',
        default: '.'
      }
    },
    /**
     * 列出目录内容
     *
     * 执行流程：
     * 1. 动态导入 fs/promises 模块
     * 2. 使用 readdir 读取目录条目（withFileTypes: true）
     * 3. 将每个条目映射为 { name, type } 对象
     * 4. 返回条目数组
     *
     * 错误处理：
     * - 目录不存在 → 捕获异常并返回错误
     * - 权限不足 → 捕获异常并返回错误
     *
     * @param args - 包含可选 path 的参数对象
     * @returns 目录条目数组（每个条目含 name 和 type）
     */
    async execute(args: Record<string, unknown>): Promise<ToolResult> {
      try {
        const fs = await import('node:fs/promises');
        const path = String(args.path ?? '.');

        const entries = await fs.readdir(path, {
          withFileTypes: true
        });

        const result = entries.map((entry) => ({
          name: entry.name,
          type: entry.isDirectory() ? 'directory' : 'file'
        }));

        return {
          success: true,
          data: result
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
   * Python 代码执行工具
   * 执行 Python 代码并返回输出结果
   *
   * 使用场景：
   * - 运行 Python 脚本进行数据处理
   * - 执行数学计算或数据分析
   * - 调用 Python 库进行图像处理、文本分析等
   * - 快速验证 Python 代码片段
   *
   * 安全注意事项：
   * - 代码在独立进程中执行
   * - 超时机制防止长时间运行
   * - 输出大小限制防止内存溢出
   */
  executePython: {
    name: 'execute_python',
    description: 'Execute Python code and return the output. Use this for data processing, calculations, or any task that requires Python.',
    produces: ['tool_result'],
    consumes: ['user_input'],
    parameters: {
      /** Python 代码字符串 */
      code: {
        type: 'string',
        description: 'The Python code to execute'
      },
      /** 执行超时时间（毫秒） */
      timeout: {
        type: 'number',
        description: 'Timeout in milliseconds (default: 30000)',
        default: 30000
      }
    },
    /**
     * 执行 Python 代码
     *
     * 执行流程：
     * 1. 验证代码参数非空
     * 2. 使用 exec 执行 Python 代码
     * 3. 返回执行结果
     *
     * 错误处理：
     * - 代码为空 → 返回错误
     * - 执行失败 → 返回 stderr 内容
     * - 超时 → 返回超时错误
     *
     * @param args - 包含 code 和可选 timeout 的参数对象
     * @returns 执行输出或错误信息
     */
    async execute(args: Record<string, unknown>, context?: ToolExecutionContext): Promise<ToolResult> {
      try {
        const code = String(args.code ?? '');
        const timeout = args.timeout ? Number(args.timeout) : 30000;

        if (!code.trim()) {
          return { success: false, data: null, error: 'Python code is required' };
        }

        return new Promise<ToolResult>((resolve) => {
          const childProcess = spawn('python3', ['-c', code], {
            timeout
          });

          let stdout = '';
          let stderr = '';

          childProcess.stdout?.on('data', (data: Buffer | string) => {
            const text = data.toString();
            stdout += text;
            context?.onStdout?.(text);
          });

          childProcess.stderr?.on('data', (data: Buffer | string) => {
            const text = data.toString();
            stderr += text;
            context?.onStderr?.(text);
          });

          childProcess.on('error', (error: Error) => {
            resolve({
              success: false,
              data: null,
              error: error.message
            });
          });

          childProcess.on('close', (code: number | null) => {
            if (code !== 0) {
              resolve({
                success: false,
                data: null,
                error: stderr.trim() || `Python process exited with code ${code}`
              });
            } else {
              resolve({
                success: true,
                data: stdout.trim() || '(no output)'
              });
            }
          });
        });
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

export default builtInTools;
