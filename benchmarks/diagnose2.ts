/**
 * 真实任务完整诊断
 * 跑 1 个任务，**不设硬超时**，看真实情况
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkflowEngine } from '../src/core/workflow-engine.js';
import type { AgentEvent } from '../src/types/agent.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LOG_FILE = path.join(__dirname, 'results', 'diagnose2.log');

async function main() {
  fs.writeFileSync(LOG_FILE, '');
  const log = (msg: string) => {
    const line = `[${new Date().toISOString()}] ${msg}`;
    console.log(line);
    fs.appendFileSync(LOG_FILE, line + '\n');
  };

  log('=== 完整诊断开始 ===');
  const engine = new WorkflowEngine({
    apiUrl: 'http://localhost:7080',
    defaultModel: 'Gemma-4-last.gguf',
    workspaceDir: './workspace',
    maxToolRounds: 3,
    contextWindowSize: 4096,
  });

  let eventCount = 0;
  const eventTypes: Record<string, number> = {};
  engine.onEvent((event: AgentEvent) => {
    eventCount++;
    eventTypes[event.type] = (eventTypes[event.type] || 0) + 1;
    const data = JSON.stringify(event.data).slice(0, 150);
    log(`  E#${eventCount.toString().padStart(3)} ${event.type.padEnd(25)} ${data}`);
  });

  log('初始化...');
  await engine.initialize();
  log('初始化完成');

  const task = '用 Python 计算 1+2+...+100 的和';
  log(`任务: ${task}`);

  const start = Date.now();
  let result = '';
  try {
    result = await engine.sendMessage(task);
    const elapsed = (Date.now() - start) / 1000;
    log(`✓ 返回 (${elapsed.toFixed(1)}s)`);
    log(`结果: ${result.slice(0, 500)}`);
  } catch (e: any) {
    const elapsed = (Date.now() - start) / 1000;
    log(`✗ 失败 (${elapsed.toFixed(1)}s): ${e.message}`);
  }

  log(`事件统计：共 ${eventCount} 个`);
  for (const [type, count] of Object.entries(eventTypes).sort((a, b) => b[1] - a[1])) {
    log(`  ${type.padEnd(25)} ${count}`);
  }
  log('=== 诊断结束 ===');
}

main().catch((e) => { console.error('Fatal:', e); process.exit(1); });
