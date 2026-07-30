#!/usr/bin/env python3
"""
Sharon 50 真实任务结果分析脚本

输入：run-real-tasks.ts 输出的 jsonl 文件
输出：
  - 控制台汇总报告
  - results/<file>.report.md （详细分析 + 优化建议）
  - results/<file>.failures.json （失败详情）

用法：
  python benchmarks/analysis/analyze-real-tasks.py <results.jsonl>
"""

import json
import sys
import os
from pathlib import Path
from collections import defaultdict, Counter
from datetime import datetime

# ============================================================================
# 加载数据
# ============================================================================

def load_results(path: str) -> list:
    results = []
    with open(path, 'r', encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                results.append(json.loads(line))
            except json.JSONDecodeError as e:
                print(f"⚠️  跳过错误行: {e}")
    return results

# ============================================================================
# 失败模式分类
# ============================================================================

def classify_failure(r: dict) -> str:
    """根据 result 字段判断失败原因"""
    if r.get('timedOut'):
        return 'timeout'
    if r.get('error') and 'TIMEOUT' in str(r.get('error', '')):
        return 'timeout'
    if r.get('error'):
        return 'engine_error'

    output = r.get('output', '')
    tool_calls = r.get('toolCalls', [])
    expect_failure = r.get('expectFailure', False)
    passed = r.get('passed', False)

    if expect_failure and not passed:
        # 期望失败但没识别出失败
        return 'failure_not_detected'
    if not expect_failure and not passed:
        # 期望成功但 check 不通过
        # 进一步分析
        if not tool_calls:
            return 'no_tool_called'
        if len(tool_calls) == 0:
            return 'no_tool_called'
        # 工具调用了但输出不对
        tool_names = [tc.get('name') for tc in tool_calls]
        all_failed = all(not tc.get('success', False) for tc in tool_calls)
        if all_failed:
            return 'all_tools_failed'
        # 工具成功了但输出没匹配
        return 'output_mismatch'

    return 'success'

# ============================================================================
# 主分析
# ============================================================================

def analyze(results: list) -> dict:
    total = len(results)
    if total == 0:
        return {'error': 'no results'}

    passed = [r for r in results if r.get('passed')]
    failed = [r for r in results if not r.get('passed')]

    # 失败原因分类
    failure_reasons = Counter()
    for r in failed:
        reason = classify_failure(r)
        failure_reasons[reason] += 1

    # 按类别
    by_cat = defaultdict(lambda: {'passed': 0, 'total': 0, 'timeouts': 0, 'no_tool': 0})
    for r in results:
        cat = r.get('category', 'unknown')
        by_cat[cat]['total'] += 1
        if r.get('passed'):
            by_cat[cat]['passed'] += 1
        if r.get('timedOut'):
            by_cat[cat]['timeouts'] += 1
        if not r.get('toolCalls'):
            by_cat[cat]['no_tool'] += 1

    # 按难度
    by_diff = defaultdict(lambda: {'passed': 0, 'total': 0})
    for r in results:
        diff = r.get('difficulty', 'unknown')
        by_diff[diff]['total'] += 1
        if r.get('passed'):
            by_diff[diff]['passed'] += 1

    # 工具使用频次 + 失败率
    tool_stats = defaultdict(lambda: {'calls': 0, 'failures': 0})
    for r in results:
        for tc in r.get('toolCalls', []):
            name = tc.get('name', 'unknown')
            tool_stats[name]['calls'] += 1
            if not tc.get('success', False):
                tool_stats[name]['failures'] += 1

    # 性能指标
    latencies = [r.get('latencyMs', 0) for r in results]
    steps = [r.get('steps', 0) for r in results]
    llm_calls = [r.get('llmCalls', 0) for r in results]

    perf = {
        'avg_latency_ms': sum(latencies) / len(latencies) if latencies else 0,
        'max_latency_ms': max(latencies) if latencies else 0,
        'avg_steps': sum(steps) / len(steps) if steps else 0,
        'avg_llm_calls': sum(llm_calls) / len(llm_calls) if llm_calls else 0,
    }

    # 期望失败 vs 期望成功
    expect_failure_results = [r for r in results if r.get('expectFailure')]
    expect_success_results = [r for r in results if not r.get('expectFailure')]

    expect_failure_passed = sum(1 for r in expect_failure_results if r.get('passed'))
    expect_success_passed = sum(1 for r in expect_success_results if r.get('passed'))

    return {
        'total': total,
        'passed': len(passed),
        'failed': len(failed),
        'pass_rate': len(passed) / total,
        'timeouts': sum(1 for r in results if r.get('timedOut')),
        'errors': sum(1 for r in results if r.get('error') and not r.get('timedOut')),
        'failure_reasons': dict(failure_reasons),
        'by_category': dict(by_cat),
        'by_difficulty': dict(by_diff),
        'tool_stats': dict(tool_stats),
        'performance': perf,
        'expect_failure_total': len(expect_failure_results),
        'expect_failure_passed': expect_failure_passed,
        'expect_success_total': len(expect_success_results),
        'expect_success_passed': expect_success_passed,
    }

# ============================================================================
# 优化建议
# ============================================================================

def generate_recommendations(analysis: dict) -> list:
    recs = []

    # 1. 总体通过率
    sr = analysis['pass_rate']
    if sr >= 0.8:
        recs.append(('✅', f"总体通过率 {sr:.1%} 良好，可上论文。"))
    elif sr >= 0.6:
        recs.append(('⚠️', f"总体通过率 {sr:.1%} 中等，建议先优化再投。"))
    else:
        recs.append(('🔴', f"总体通过率 {sr:.1%} 偏低，必须先优化。"))

    # 2. 期望失败的检测率（鲁棒性）
    if analysis['expect_failure_total'] > 0:
        ef_rate = analysis['expect_failure_passed'] / analysis['expect_failure_total']
        if ef_rate >= 0.7:
            recs.append(('✅', f"失败检测率 {ef_rate:.1%} 良好，验证器工作正常。"))
        else:
            recs.append(('🔴', f"失败检测率仅 {ef_rate:.1%}，验证器无法识别常见错误（文件不存在/URL 404/权限拒绝等），**优先优化 Verifier 的失败判定逻辑**。"))

    # 3. 超时率
    timeout_rate = analysis['timeouts'] / analysis['total']
    if timeout_rate > 0.2:
        recs.append(('🔴', f"超时率 {timeout_rate:.1%} 过高，建议：\n   - 缩短 `task.timeout_ms`（如降到 60s）\n   - 加强 anchor 退出条件\n   - 检查是否规划出过深的路径"))

    # 4. 类别通过率
    for cat, st in analysis['by_category'].items():
        if st['total'] == 0:
            continue
        rate = st['passed'] / st['total']
        if rate < 0.5:
            recs.append(('🔴', f"类别 `{cat}` 通过率 {rate:.1%} 偏低 ({st['passed']}/{st['total']})，重点排查。"))
        elif rate < 0.7:
            recs.append(('⚠️', f"类别 `{cat}` 通过率 {rate:.1%}，可优化。"))

    # 5. 工具失败率
    for tool, st in analysis['tool_stats'].items():
        if st['calls'] == 0:
            continue
        fail_rate = st['failures'] / st['calls']
        if fail_rate > 0.3:
            recs.append(('⚠️', f"工具 `{tool}` 失败率 {fail_rate:.1%} ({st['failures']}/{st['calls']})，需检查实现或 prompt。"))

    # 6. 性能
    perf = analysis['performance']
    if perf['avg_latency_ms'] > 60000:
        recs.append(('⚠️', f"平均耗时 {perf['avg_latency_ms']/1000:.1f}s 较长，2080S 跑 7B 限制明显。"))

    # 7. 无工具调用
    no_tool_total = sum(1 for r in analysis['by_category'].values() for k in [r] if k.get('no_tool', 0))
    if no_tool_total > 0:
        recs.append(('🔴', f"有 {no_tool_total} 个任务未调用任何工具。可能是：\n   - 任务太简单 LLM 直接答了\n   - LLM 没识别出需要工具\n   - 系统提示词没引导工具使用"))

    return recs

# ============================================================================
# 报告生成
# ============================================================================

def generate_report(results: list, analysis: dict, source_path: str) -> str:
    lines = []
    lines.append(f"# Sharon 50 真实任务测试报告\n")
    lines.append(f"> **测试时间**: {datetime.now().isoformat()}\n")
    lines.append(f"> **数据来源**: `{source_path}`\n")
    lines.append(f"> **总任务数**: {analysis['total']}\n\n")

    lines.append(f"## 一、总体结果\n")
    lines.append(f"| 指标 | 数值 |\n|---|---|\n")
    lines.append(f"| **通过率 (SR)** | **{analysis['pass_rate']:.1%}** ({analysis['passed']}/{analysis['total']}) |\n")
    lines.append(f"| 失败数 | {analysis['failed']} |\n")
    lines.append(f"| 超时数 | {analysis['timeouts']} |\n")
    lines.append(f"| 引擎错误 | {analysis['errors']} |\n")
    lines.append(f"| 平均耗时 | {analysis['performance']['avg_latency_ms']/1000:.1f}s |\n")
    lines.append(f"| 平均步数 | {analysis['performance']['avg_steps']:.1f} |\n")
    lines.append(f"| 平均 LLM 调用 | {analysis['performance']['avg_llm_calls']:.1f} |\n\n")

    lines.append(f"### 期望分类\n")
    lines.append(f"| 类别 | 任务数 | 通过 | 通过率 |\n|---|---|---|---|\n")
    lines.append(f"| 期望成功 | {analysis['expect_success_total']} | {analysis['expect_success_passed']} | {analysis['expect_success_passed']/max(analysis['expect_success_total'],1):.1%} |\n")
    lines.append(f"| 期望失败（鲁棒性） | {analysis['expect_failure_total']} | {analysis['expect_failure_passed']} | {analysis['expect_failure_passed']/max(analysis['expect_failure_total'],1):.1%} |\n\n")

    lines.append(f"## 二、按类别分析\n")
    lines.append(f"| 类别 | 通过/总数 | 通过率 | 超时 | 未调工具 |\n|---|---|---|---|---|\n")
    for cat, st in analysis['by_category'].items():
        rate = st['passed'] / st['total'] if st['total'] > 0 else 0
        lines.append(f"| {cat} | {st['passed']}/{st['total']} | {rate:.1%} | {st['timeouts']} | {st['no_tool']} |\n")
    lines.append("\n")

    lines.append(f"## 三、按难度分析\n")
    lines.append(f"| 难度 | 通过/总数 | 通过率 |\n|---|---|---|\n")
    for diff, st in analysis['by_difficulty'].items():
        rate = st['passed'] / st['total'] if st['total'] > 0 else 0
        lines.append(f"| {diff} | {st['passed']}/{st['total']} | {rate:.1%} |\n")
    lines.append("\n")

    lines.append(f"## 四、工具使用统计\n")
    lines.append(f"| 工具 | 调用次数 | 失败次数 | 失败率 |\n|---|---|---|---|\n")
    for tool, st in sorted(analysis['tool_stats'].items(), key=lambda x: -x[1]['calls']):
        fail_rate = st['failures'] / st['calls'] if st['calls'] > 0 else 0
        lines.append(f"| `{tool}` | {st['calls']} | {st['failures']} | {fail_rate:.1%} |\n")
    lines.append("\n")

    lines.append(f"## 五、失败原因分布\n")
    if analysis['failure_reasons']:
        lines.append(f"| 失败类型 | 数量 | 占比 |\n|---|---|---|\n")
        total_failed = sum(analysis['failure_reasons'].values())
        for reason, count in sorted(analysis['failure_reasons'].items(), key=lambda x: -x[1]):
            pct = count / total_failed if total_failed > 0 else 0
            lines.append(f"| {reason} | {count} | {pct:.1%} |\n")
    else:
        lines.append("无失败 🎉\n")
    lines.append("\n")

    # 失败详情
    lines.append(f"## 六、失败任务详情\n\n")
    failed = [r for r in results if not r.get('passed')]
    for r in failed[:30]:  # 最多 30 个
        lines.append(f"### {r['taskId']} ({r.get('category')}/{r.get('difficulty')})\n")
        lines.append(f"- **任务**: {r.get('output', '')[:150]}...\n" if len(r.get('output', '')) > 150 else f"- **任务输出**: {r.get('output', '')[:150]}\n")
        lines.append(f"- **错误**: {r.get('error', 'N/A')}\n")
        lines.append(f"- **超时**: {r.get('timedOut', False)}\n")
        lines.append(f"- **工具调用**: {[tc.get('name') for tc in r.get('toolCalls', [])]}\n")
        lines.append(f"- **步数/LLM调用**: {r.get('steps', 0)}/{r.get('llmCalls', 0)}\n\n")
    if len(failed) > 30:
        lines.append(f"... 还有 {len(failed) - 30} 个失败任务未列出，详见原始 jsonl。\n\n")

    # 优化建议
    lines.append(f"## 七、优化建议（按优先级）\n\n")
    recs = generate_recommendations(analysis)
    for i, (icon, rec) in enumerate(recs, 1):
        lines.append(f"### {i}. {icon} {rec}\n\n")

    return ''.join(lines)

# ============================================================================
# Main
# ============================================================================

def main():
    if len(sys.argv) < 2:
        print("用法: python analyze-real-tasks.py <results.jsonl>")
        sys.exit(1)

    path = sys.argv[1]
    if not os.path.exists(path):
        print(f"❌ 文件不存在: {path}")
        sys.exit(1)

    print(f"📂 加载: {path}")
    results = load_results(path)
    print(f"📊 任务数: {len(results)}\n")

    if len(results) == 0:
        print("❌ 没有结果数据")
        sys.exit(1)

    # 分析
    analysis = analyze(results)

    # 打印汇总到控制台
    print("=" * 70)
    print("📊 Sharon 50 真实任务结果汇总")
    print("=" * 70)
    print(f"总任务:   {analysis['total']}")
    print(f"通过:     {analysis['passed']} ({analysis['pass_rate']:.1%})")
    print(f"失败:     {analysis['failed']}")
    print(f"超时:     {analysis['timeouts']}")
    print(f"错误:     {analysis['errors']}")
    print(f"期望成功通过率: {analysis['expect_success_passed']/max(analysis['expect_success_total'],1):.1%}")
    print(f"期望失败检测率: {analysis['expect_failure_passed']/max(analysis['expect_failure_total'],1):.1%}")
    print()
    print("按类别:")
    for cat, st in analysis['by_category'].items():
        rate = st['passed']/st['total'] if st['total'] > 0 else 0
        print(f"  {cat:10s}  {st['passed']:2d}/{st['total']:2d}  ({rate:.0%})  timeouts={st['timeouts']}  no_tool={st['no_tool']}")
    print()
    print("工具使用:")
    for tool, st in sorted(analysis['tool_stats'].items(), key=lambda x: -x[1]['calls']):
        fail_rate = st['failures']/st['calls'] if st['calls'] > 0 else 0
        print(f"  {tool:30s}  {st['calls']:3d} 次  失败 {st['failures']:2d}  ({fail_rate:.0%})")

    # 生成报告
    report = generate_report(results, analysis, path)
    report_path = path.replace('.jsonl', '.report.md')
    with open(report_path, 'w', encoding='utf-8') as f:
        f.write(report)
    print(f"\n📄 报告已生成: {report_path}")

    # 失败详情
    failed = [r for r in results if not r.get('passed')]
    fail_path = path.replace('.jsonl', '.failures.json')
    with open(fail_path, 'w', encoding='utf-8') as f:
        json.dump(failed, f, ensure_ascii=False, indent=2)
    print(f"📄 失败详情: {fail_path}")

    # 优化建议
    print("\n" + "=" * 70)
    print("🔧 优化建议")
    print("=" * 70)
    for i, (icon, rec) in enumerate(generate_recommendations(analysis), 1):
        print(f"\n{i}. {icon} {rec}")

if __name__ == '__main__':
    main()
