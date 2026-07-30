/**
 * 50 真实任务主调度脚本
 *
 * 读取 sharon-50-real.jsonl，逐个跑任务，输出进度和结果，
 * 把所有结果落盘到 results/ 目录的 jsonl 文件。
 *
 * 用法：
 *   # 跑全 50 题
 *   npx tsx benchmarks/run-real-tasks.ts
 *
 *   # 跑前 5 题（冒烟测试）
 *   npx tsx benchmarks/run-real-tasks.ts --limit 5
 *
 *   # 指定模型
 *   npx tsx benchmarks/run-real-tasks.ts --model qwen2.5:3b
 *
 *   # 从某题开始（断点续跑）
 *   npx tsx benchmarks/run-real-tasks.ts --from R10
 *
 *   # 跑指定 id
 *   npx tsx benchmarks/run-real-tasks.ts --only R01,R05,R10
 *
 * @module benchmarks/run-real-tasks
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRealTask } from './runners/sharon-real-task-runner.js';
import type { Task, TaskResult } from './runners/sharon-real-task-runner.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TASKS_FILE = path.join(__dirname, 'tasks/sharon-50-real.jsonl');
const RESULTS_DIR = path.join(__dirname, 'results');

// ============================================================================
// CLI 参数
// ============================================================================

interface CLIArgs {
  limit?: number;
  from?: string;
  only?: string[];
  model?: string;
  apiUrl?: string;
  workspaceDir?: string;
  outputFile?: string;
}

function parseArgs(): CLIArgs {
  const args: CLIArgs = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--limit') args.limit = parseInt(argv[++i]);
    else if (a === '--from') args.from = argv[++i];
    else if (a === '--only') args.only = argv[++i].split(',');
    else if (a === '--model') args.model = argv[++i];
    else if (a === '--api') args.apiUrl = argv[++i];
    else if (a === '--workspace') args.workspaceDir = argv[++i];
    else if (a === '--output') args.outputFile = argv[++i];
    else if (a === '--help' || a === '-h') {
      console.log(`
Usage: npx tsx benchmarks/run-real-tasks.ts [options]

Options:
  --limit N        只跑前 N 题
  --from R10       从 R10 开始（包含 R10）
  --only R01,R05   只跑指定题（逗号分隔）
  --model NAME     指定模型（默认 qwen2.5:7b）
  --api URL        LLM API 地址（默认 http://localhost:11434）
  --workspace DIR  工作目录（默认 ./workspace）
  --output FILE    输出文件名（默认按时间戳）
      `);
      process.exit(0);
    }
  }
  return args;
}

// ============================================================================
// 主流程
// ============================================================================

async function main() {
  const args = parseArgs();

  // 读取任务
  const content = fs.readFileSync(TASKS_FILE, 'utf-8');
  let tasks: Task[] = content
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));

  console.log(`\n📋 加载 ${tasks.length} 个任务`);

  // 过滤
  if (args.only) {
    tasks = tasks.filter((t) => args.only!.includes(t.id));
    console.log(`   --only 过滤: ${tasks.length} 个任务`);
  } else if (args.from) {
    const fromIdx = tasks.findIndex((t) => t.id === args.from);
    if (fromIdx >= 0) {
      tasks = tasks.slice(fromIdx);
      console.log(`   --from ${args.from}: 剩余 ${tasks.length} 个任务`);
    }
  }
  if (args.limit) {
    tasks = tasks.slice(0, args.limit);
    console.log(`   --limit ${args.limit}: 剩余 ${tasks.length} 个任务`);
  }

  // 准备输出
  if (!fs.existsSync(RESULTS_DIR)) fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const model = args.model || 'qwen2.5:7b';
  const outFile = args.outputFile || path.join(RESULTS_DIR, `${ts}_${model.replace(/[:.]/g, '-')}_real50.jsonl`);

  console.log(`🤖 模型: ${model}`);
  console.log(`📁 输出: ${outFile}\n`);

  // 跑
  const results: TaskResult[] = [];
  const startAll = Date.now();

  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const n = i + 1;
    const total = tasks.length;
    process.stdout.write(`[${n.toString().padStart(2)}/${total}] ${task.id} (${task.category}/${task.difficulty}) ... `);

    const t0 = Date.now();
    const result = await runRealTask(task, {
      model: args.model,
      apiUrl: args.apiUrl,
      workspaceDir: args.workspaceDir,
    });
    const t1 = Date.now();

    // 实时输出
    const tag = result.timedOut ? '⏱️ TIMEOUT' :
                result.error ? '❌ ERROR' :
                result.passed ? '✅ PASS' : '❌ FAIL';
    console.log(`${tag}  ${(t1 - t0) / 1000}s  steps=${result.steps} calls=${result.llmCalls} tools=${result.toolCalls.length}`);

    if (result.error) console.log(`     error: ${result.error.slice(0, 100)}`);
    if (result.toolCalls.length > 0) {
      const toolsUsed = [...new Set(result.toolCalls.map((t) => t.name))].join(',');
      console.log(`     tools: ${toolsUsed}`);
    }

    results.push(result);

    // 实时落盘（防中断丢失）
    fs.appendFileSync(outFile, JSON.stringify(result) + '\n');
  }

  const totalMs = Date.now() - startAll;

  // 汇总
  console.log('\n' + '='.repeat(70));
  console.log('📊 汇总');
  console.log('='.repeat(70));

  const passed = results.filter((r) => r.passed).length;
  const total = results.length;
  console.log(`总任务:   ${total}`);
  console.log(`通过:     ${passed} (${(passed / total * 100).toFixed(1)}%)`);
  console.log(`失败:     ${total - passed}`);
  console.log(`超时:     ${results.filter((r) => r.timedOut).length}`);
  console.log(`错误:     ${results.filter((r) => r.error).length}`);
  console.log(`总耗时:   ${(totalMs / 1000).toFixed(1)}s`);
  console.log(`平均:     ${(totalMs / total / 1000).toFixed(1)}s/题`);

  // 按类别分组
  const byCat: Record<string, { passed: number; total: number }> = {};
  for (const r of results) {
    if (!byCat[r.category]) byCat[r.category] = { passed: 0, total: 0 };
    byCat[r.category].total++;
    if (r.passed) byCat[r.category].passed++;
  }
  console.log('\n按类别:');
  for (const [cat, st] of Object.entries(byCat)) {
    const pct = (st.passed / st.total * 100).toFixed(0);
    console.log(`  ${cat.padEnd(10)} ${st.passed}/${st.total} (${pct}%)`);
  }

  // 按难度
  const byDiff: Record<string, { passed: number; total: number }> = {};
  for (const r of results) {
    if (!byDiff[r.difficulty]) byDiff[r.difficulty] = { passed: 0, total: 0 };
    byDiff[r.difficulty].total++;
    if (r.passed) byDiff[r.difficulty].passed++;
  }
  console.log('\n按难度:');
  for (const [diff, st] of Object.entries(byDiff)) {
    const pct = (st.passed / st.total * 100).toFixed(0);
    console.log(`  ${diff.padEnd(10)} ${st.passed}/${st.total} (${pct}%)`);
  }

  // 工具使用统计
  const toolUsage: Record<string, number> = {};
  for (const r of results) {
    for (const tc of r.toolCalls) {
      toolUsage[tc.name] = (toolUsage[tc.name] || 0) + 1;
    }
  }
  console.log('\n工具使用频次:');
  for (const [tool, count] of Object.entries(toolUsage).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${tool.padEnd(30)} ${count} 次`);
  }

  console.log(`\n📄 结果文件: ${outFile}`);
  console.log('\n下一步：python benchmarks/analysis/analyze-real-tasks.py ' + outFile);
}

main().catch((e) => {
  console.error('💥 Fatal:', e);
  process.exit(1);
});
