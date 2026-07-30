# Sharon 50 真实任务测试 — 跑分指南

> **目标**：在 50 个真实风格的任务上端到端测试 Sharon，找出真实问题，然后优化项目。

---

## 一、50 任务设计

### 4 大类别

| 类别 | 数量 | 难度 | 测的能力 |
|---|---|---|---|
| **single** | 15 | easy | 单工具调用（web_search / python / shell / read / write / list / datetime） |
| **multi** | 15 | medium | 多工具组合（搜索+写文件 / 读+算+写） |
| **multiturn** | 10 | medium-hard | 多轮对话 + 上下文状态衔接 |
| **failure** | 10 | medium-hard | 失败检测（404 / 权限 / 超时 / 不存在） |

### 任务文件

位置：[`tasks/sharon-50-real.jsonl`](file:///home/mulin/workspace/sharon/benchmarks/tasks/sharon-50-real.jsonl)

每行一个任务，schema：

```json
{
  "id": "R01",
  "category": "single",
  "difficulty": "easy",
  "question": "查询北京今天的天气情况",
  "required_tools": ["web_search"],
  "check_type": "text_contains",
  "check_target": ["北京", "天气"],
  "timeout_ms": 120000
}
```

**check_type** 支持：
- `text_contains`：输出**全部**包含 target
- `text_contains_any`：输出**任一**包含 target（用于 failure 任务）
- `file_exists`：target 路径的文件存在
- `file_contains`：文件存在且包含 target

---

## 二、跑分流程

### 第 1 步：环境准备

```bash
# 1. 启动 Ollama（如果没起）
ollama serve &
# 2. 拉模型（已拉过可跳过）
ollama pull qwen2.5:7b
# 3. 确认能访问
curl http://localhost:11434/api/tags
```

### 第 2 步：冒烟测试（先跑 3 题，5 分钟内）

```bash
cd /home/mulin/workspace/sharon
npx tsx benchmarks/run-real-tasks.ts --limit 3
```

**预期输出**：
```
📋 加载 50 个任务
   --limit 3: 剩余 3 个任务
🤖 模型: qwen2.5:7b
📁 输出: benchmarks/results/2026-07-13_..._real50.jsonl

[ 1/3] R01 (single/easy) ... ✅ PASS  8.3s  steps=2 calls=3 tools=web_search
[ 2/3] R02 (single/easy) ... ✅ PASS  6.1s  steps=2 calls=2 tools=execute_python
[ 3/3] R03 (single/easy) ... ✅ PASS  4.7s  steps=1 calls=1 tools=get_current_time
```

**如果 3 题都过**：进入第 3 步
**如果有失败**：先排查（见 §四 常见问题）

### 第 3 步：跑全 50 题

```bash
npx tsx benchmarks/run-real-tasks.ts
```

**预计耗时**：
- 单题 30s × 50 题 ≈ 25 分钟
- multiturn 题 × 2 轮 ≈ 40 分钟
- **总计约 40~60 分钟**

输出文件：`benchmarks/results/<时间戳>_qwen2.5-7b_real50.jsonl`

### 第 4 步：分析结果

```bash
python3 benchmarks/analysis/analyze-real-tasks.py \
  benchmarks/results/<你的文件>.jsonl
```

**生成 3 个文件**：
- `<文件>.report.md` — 详细 Markdown 报告
- `<文件>.failures.json` — 失败任务详情
- 控制台汇总 + 优化建议

---

## 三、CLI 参数速查

```bash
# 跑全 50 题
npx tsx benchmarks/run-real-tasks.ts

# 跑前 10 题（快速验证）
npx tsx benchmarks/run-real-tasks.ts --limit 10

# 跑指定题
npx tsx benchmarks/run-real-tasks.ts --only R01,R05,R10

# 换模型（如果 Ollama 装了别的）
npx tsx benchmarks/run-real-tasks.ts --model qwen2.5:3b

# 用别的 API（不是默认 Ollama）
npx tsx benchmarks/run-real-tasks.ts --api http://localhost:7333

# 断点续跑（从 R20 开始）
npx tsx benchmarks/run-real-tasks.ts --from R20
```

---

## 四、常见问题排查

### Q1：跑不起来，提示找不到模块

```bash
# 确认在项目根目录
cd /home/mulin/workspace/sharon
# 确认依赖装好
npm install
# 用 tsx 直接跑（项目已经配 tsx）
npx tsx benchmarks/run-real-tasks.ts --limit 1
```

### Q2：所有任务都 timeout

原因：API 不通。检查：
```bash
# Ollama 是否在跑
curl http://localhost:11434/api/tags
# 模型是否对
ollama list
# 网络是否通（如果是远程）
curl http://your-llm-server:port/v1/models
```

### Q3：工具调用全失败

可能原因：
- 内置工具未注册（应该 OK，WorkflowEngine 会自动注册）
- 工具 schema 不匹配（小模型识别不出来）
- 系统提示词引导不够

排查：
```bash
# 先手动跑 1 题，看完整输出
npx tsx benchmarks/run-real-tasks.ts --only R01
# 打开 results/ 下的 jsonl，看 toolCalls 数组
cat results/<file>.jsonl | head -1 | python3 -m json.tool
```

### Q4：failure 任务全过不了

正常。failure 任务（10 个）测的是**鲁棒性**，期望模型能识别出"任务失败"并正确报告。如果都过不了：
- 验证器 (Verifier) 的失败判定逻辑需要加强
- LLM 的 prompt 需要更明确地引导它说"这个任务失败了"

### Q5：multiturn 任务第 2 轮答非所问

正常。multiturn 任务依赖**跨任务状态衔接**（`lastSystemState`）。如果失败：
- 检查 `enableStateSnapshot: true`（runner 已默认开启）
- 检查 `agent.sendMessage()` 不会清空状态

---

## 五、预期结果参考

### 健康（可上论文）
- 总体 SR ≥ 70%
- 期望成功 SR ≥ 75%
- 期望失败检测率 ≥ 60%
- 单题平均耗时 < 30s

### 需优化
- 总体 SR 50~70%
- 某个类别 SR 偏低（< 50%）
- 工具失败率 > 30%

### 必须修复
- 总体 SR < 50%
- 超时率 > 30%
- 大量任务"未调工具"

---

## 六、优化工作流

跑完 50 题拿到报告后，按以下顺序优化：

### 第一波：高频工具失败

读 `*.failures.json`，找出失败最多的工具：
- 如果 `web_search` 失败多 → 检查网络 / DuckDuckGo 解析
- 如果 `execute_python` 失败多 → 检查 Python 沙箱
- 如果 `execute_shell_command` 失败多 → 检查安全策略

### 第二波：单类别 SR 低

按报告"按类别分析"表：
- `failure` 类别低 → **加强 Verifier 失败判定**（这是论文核心卖点）
- `multiturn` 类别低 → 检查 `lastSystemState` 持久化
- `multi` 类别低 → 检查锚点规划（`AnchorPlanner`）的多工具组合能力

### 第三波：性能调优

- 单题 > 60s → 减少 `maxRounds` / 加强 anchor 退出条件
- 大量超时 → 检查 `compactionEnabled` 和 `contextWindowSize`

### 第四波：回归验证

优化后**重跑全 50 题**，对比新旧报告：
```bash
# 优化前
npx tsx benchmarks/run-real-tasks.ts --model qwen2.5:7b --output before.jsonl
# 优化
# ... 改代码 ...
# 优化后
npx tsx benchmarks/run-real-tasks.ts --model qwen2.5:7b --output after.jsonl
# 对比
python3 benchmarks/analysis/analyze-real-tasks.py before.jsonl
python3 benchmarks/analysis/analyze-real-tasks.py after.jsonl
```

---

## 七、产出物清单

完成本轮 50 任务测试 + 优化后，应该有：

| 路径 | 内容 | 论文对应 |
|---|---|---|
| `benchmarks/tasks/sharon-50-real.jsonl` | 50 任务 | §5.1 Setup |
| `benchmarks/results/*.jsonl` | 原始数据 | 数据可用性 |
| `benchmarks/results/*.report.md` | 报告 | §5.2 引用 |
| `benchmarks/run-real-tasks.ts` | 可执行 runner | 开源 artifact |
| `benchmarks/analysis/analyze-real-tasks.py` | 分析脚本 | 开源 artifact |

---

## 八、跑分命令合集（复制即可）

```bash
# === 0. 准备 ===
ollama serve &
ollama pull qwen2.5:7b

# === 1. 冒烟 ===
cd /home/mulin/workspace/sharon
npx tsx benchmarks/run-real-tasks.ts --limit 3

# === 2. 跑全 50 ===
npx tsx benchmarks/run-real-tasks.ts

# === 3. 分析 ===
python3 benchmarks/analysis/analyze-real-tasks.py \
  benchmarks/results/$(ls -t benchmarks/results/ | head -1)
```

---

## 九、下一步：基于报告优化

跑完分析后，根据 `*.report.md` 第七节"优化建议"逐项处理：
- 🔴 标记：**必须修复**（影响论文核心卖点）
- ⚠️ 标记：**应该优化**（影响 SR 数据）
- ✅ 标记：**锦上添花**

每修一项，重跑全 50 题验证。

**目标**：通过 2~3 轮"跑 → 修 → 跑"循环，把总体 SR 从初始值提升到 70%+，failure 检测率提升到 60%+。
