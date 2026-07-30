/**
 * 真实任务诊断脚本
 * 跑 1 个任务，把所有事件流落盘到文件，便于排查
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkflowEngine } from '../src/core/workflow-engine.js';
import type { AgentEvent } from '../src/types/agent.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LOG_FILE = path.join(__dirname, 'results', 'diagnose.log');

async function main() {
  // 清空日志
  fs.writeFileSync(LOG_FILE, '');
  const log = (msg: string) => {
    const line = `[${new Date().toISOString()}] ${msg}`;
    console.log(line);
    fs.appendFileSync(LOG_FILE, line + '\n');
  };

  log('=== 诊断开始 ===');
  log('1. 准备 WorkflowEngine');

  const engine = new WorkflowEngine({
    apiUrl: 'http://localhost:7080',
    defaultModel: 'Gemma-4-last.gguf',
    workspaceDir: './workspace',
    maxToolRounds: 5,
    contextWindowSize: 4096,
  });

  log('2. 订阅所有事件');
  let eventCount = 0;
  const eventTypes: Record<string, number> = {};
  engine.onEvent((event: AgentEvent) => {
    eventCount++;
    eventTypes[event.type] = (eventTypes[event.type] || 0) + 1;
    log(`  EVENT #${eventCount}  type=${event.type}  data=${JSON.stringify(event.data).slice(0, 200)}`);
  });

  log('3. 初始化引擎（initialize）');
  try {
    await engine.initialize();
    log('   ✓ initialize 成功');
  } catch (e: any) {
    log(`   ✗ initialize 失败: ${e.message}`);
    return;
  }

  log('4. 直接发任务（sendMessage）');
  const task = '用 Python 计算 1+2+...+100 的和';
  log(`   task = ${task}`);

  const start = Date.now();
  let result = '';
  try {
    // 30 秒硬超时
    result = await Promise.race([
      engine.sendMessage(task),
      new Promise<string>((_, rej) =>
        setTimeout(() => rej(new Error('HARD_TIMEOUT_30S')), 30000)
      ),
    ]);
    log(`   ✓ sendMessage 返回（${(Date.now() - start) / 1000}s）`);
    log(`   result = ${result.slice(0, 300)}`);
  } catch (e: any) {
    log(`   ✗ sendMessage 失败（${(Date.now() - start) / 1000}s）: ${e.message}`);
  }

  log(`5. 事件统计：共 ${eventCount} 个`);
  for (const [type, count] of Object.entries(eventTypes).sort((a, b) => b[1] - a[1])) {
    log(`   ${type.padEnd(30)}  ${count}`);
  }

  log('=== 诊断结束 ===');
  log(`日志文件: ${LOG_FILE}`);
}

main().catch((e) => {
  console.error('Fatal:', e);
  process.exit(1);
});
