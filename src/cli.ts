/**
 * Sharon 主程序入口
 * 
 * 这是整个应用的启动文件，负责：
 * 1. 初始化 Agent 实例（从环境变量读取配置）
 * 2. 注册所有内置工具
 * 3. 创建并启动 TUI 交互界面
 * 4. 处理全局错误和优雅退出
 * 
 * 使用方式：
 * - 直接运行：`npx tsx src/cli.ts`
 * - 或通过 package.json scripts 配置后运行：`npm start`
 * 
 * 环境变量配置：
 * - SHARON_API_URL: API 服务器地址（默认: http://127.0.0.1:7080）
 * - SHARON_MODEL: 默认使用的模型名称（默认: 自动从服务器获取）
 * - SHARON_COMPACTION_ENABLED: 是否启用对话压缩（默认: true）
 * - SHARON_CONTEXT_WINDOW: 上下文窗口大小（token 数，默认: 8192）
 */

import { Agent } from './core/agent.js';
import { SharonTUI } from './ui/tui.js';
import { builtInTools } from './core/builtin-tools.js';
import { webTools } from './core/web-tools.js';

/**
 * 应用主函数
 * 初始化并启动 Sharon AI 助手
 * 
 * 初始化流程：
 * 1. 创建 Agent 实例，应用环境变量配置
 * 2. 注册内置工具集（Shell 命令、时间、文件操作等）
 * 3. 创建 TUI 实例并绑定到 Agent
 * 4. 启动交互式命令行界面
 * 
 * 错误处理：
 * - 捕获致命错误并输出到 stderr
 * - 以非零退出码终止进程，便于脚本检测错误
 */
async function main(): Promise<void> {
  const agent = new Agent({
    apiUrl: process.env.SHARON_API_URL || 'http://127.0.0.1:7080',
    defaultModel: process.env.SHARON_MODEL || '',
    memoryDir: process.env.SHARON_MEMORY_DIR,
    memoryEnabled: process.env.SHARON_MEMORY_ENABLED !== 'false',
    workspaceDir: process.env.SHARON_WORKSPACE_DIR,
    planningEnabled: process.env.SHARON_PLANNING_ENABLED !== 'false',
    compactionEnabled: process.env.SHARON_COMPACTION_ENABLED !== 'false',
    contextWindowSize: process.env.SHARON_CONTEXT_WINDOW ? parseInt(process.env.SHARON_CONTEXT_WINDOW, 10) : undefined,
    toolTimeout: process.env.SHARON_TOOL_TIMEOUT ? parseInt(process.env.SHARON_TOOL_TIMEOUT, 10) : 30000,
    toolMaxRetries: process.env.SHARON_TOOL_MAX_RETRIES ? parseInt(process.env.SHARON_TOOL_MAX_RETRIES, 10) : 0
  });

  Object.values(builtInTools).forEach((tool) => {
    agent.getTools().register(tool);
  });

  Object.values(webTools).forEach((tool) => {
    agent.getTools().register(tool);
  });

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
