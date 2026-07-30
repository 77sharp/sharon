/**
 * Sharon 主程序入口
 * 
 * 这是整个应用的启动文件，负责：
 * 1. 初始化 Agent 实例（通过 ModuleRegistry 自动注册所有模块）
 * 2. 创建并启动 TUI 交互界面
 * 3. 处理全局错误和优雅退出
 * 
 * 使用方式：
 * - 直接运行：`npx tsx src/cli.ts`
 * - 或通过 package.json scripts 配置后运行：`npm start`
 * 
 * 环境变量配置：
 * - SHARON_API_URL: API 服务器地址（默认: http://127.0.0.1:7080）
 * - SHARON_MODEL: 默认使用的模型名称（默认: 自动从服务器获取）
 * - SHARON_COMPACTION_ENABLED: 是否启用对话压缩（默认: true）
 * - SHARON_CONTEXT_WINDOW: 上下文窗口大小（token 数，默认: 16384）
 * - SHARON_MEMORY_ENABLED: 是否启用记忆系统（默认: true）
 * - SHARON_MEMORY_DIR: 记忆存储目录
 * - SHARON_WORKSPACE_DIR: 工作空间目录
 * - SHARON_TOOL_TIMEOUT: 工具执行超时（毫秒，默认: 30000）
 * - SHARON_TOOL_MAX_RETRIES: 工具最大重试次数（默认: 0)
 */

import { Agent } from './core/agent.js';
import { WorkflowEngine } from './core/workflow-engine.js';
import { SharonTUI } from './ui/tui.js';
import { loadConfig } from './core/config/config-loader.js';

/**
 * 应用主函数
 * 初始化并启动 Sharon AI 助手
 * 
 * 初始化流程：
 * 1. 创建 Agent 实例（自动通过 ModuleRegistry 注册所有子系统模块）
 * 2. 调用 agent.initialize() 初始化所有模块（工具、记忆、规划、技能等）
 * 3. 创建 TUI 实例并绑定到 Agent
 * 4. 启动交互式命令行界面
 * 
 * 工具注册说明：
 * - 内置工具（Shell、文件、时间、Python 等）由 ToolModule 自动注册
 * - Web 工具（网络搜索、网页抓取等）由 ToolModule 自动注册
 * - 记忆工具由 MemoryModule 在初始化时通过 ModuleContext 注册
 * - 技能系统由 SkillModule 自动注册内置技能
 * - 无需手动调用 getTools().register()
 * 
 * 错误处理：
 * - 捕获致命错误并输出到 stderr
 * - 以非零退出码终止进程，便于脚本检测错误
 */
async function main(): Promise<void> {
  // 加载项目级 config（spec eliminate-string-hardcoding Task 7）
  const cfg = loadConfig();
  // 顶层编排者：WorkflowEngine（从启动即统筹整个工作流）
  const engine = new WorkflowEngine({
    apiUrl: process.env.SHARON_API_URL || cfg.api.apiUrl,
    defaultModel: process.env.SHARON_MODEL || '',
    memoryDir: process.env.SHARON_MEMORY_DIR,
    memoryEnabled: process.env.SHARON_MEMORY_ENABLED !== 'false',
    workspaceDir: process.env.SHARON_WORKSPACE_DIR,
    compactionEnabled: process.env.SHARON_COMPACTION_ENABLED !== 'false',
    contextWindowSize: process.env.SHARON_CONTEXT_WINDOW ? parseInt(process.env.SHARON_CONTEXT_WINDOW, 10) : undefined,
    toolTimeout: process.env.SHARON_TOOL_TIMEOUT ? parseInt(process.env.SHARON_TOOL_TIMEOUT, 10) : 30000,
    toolMaxRetries: process.env.SHARON_TOOL_MAX_RETRIES ? parseInt(process.env.SHARON_TOOL_MAX_RETRIES, 10) : 0
  });

  // Agent 作为薄门面供 TUI 兼容使用
  const agent = new Agent(engine);

  // 初始化所有模块（工具、记忆、压缩、技能、LLM、实体等通过 ModuleRegistry 自动注册）
  // 同时启动 Dashboard（环境变量 SHARON_DASHBOARD=on 时）
  await agent.initialize();

  const tui = new SharonTUI(agent);

  try {
    await tui.start();
  } catch (error) {
    console.error('Fatal error:', error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

// 执行主函数
main();
