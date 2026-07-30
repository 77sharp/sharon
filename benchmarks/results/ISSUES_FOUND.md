# Sharon 真实任务测试 — 发现的问题清单

> **测试日期**: 2026-07-13
> **测试方式**: 1 道简单 Python 计算题 `用 Python 计算 1+2+...+100 的和`
> **模型**: Gemma-4-last.gguf (8.95B Q4) on llama.cpp :7080
> **结果**: 引擎跑通 19.7s，但**答非所问 + 0 个工具调用 + 状态污染**

---

## 一、问题总览

| # | 问题 | 严重度 | 证据（事件 ID） |
|---|---|---|---|
| 1 | 状态污染：自动加载 78 个旧实体 | 🔴 P0 | E#3 |
| 2 | LLM 未调用工具：`hasToolCalls: false` | 🔴 P0 | E#31 |
| 3 | 答非所问：英文泛答，0 工具，0 答案 | 🔴 P0 | E#115 |
| 4 | 验证器过于宽松：检查"非空"通过 | 🟠 P1 | E#35-37 |
| 5 | Workspace 扫描过重：78 个实体 | 🟠 P1 | E#68-103 |
| 6 | 端到端延迟 19.7s（应 < 5s） | 🟠 P1 | 总耗时 |
| 7 | Workspace 混杂无关文件 | 🟡 P2 | 文件清单 |
| 8 | Runner 事件订阅字段错 | 🟡 P2 | runner 代码 |

---

## 二、问题 1：状态污染（🔴 P0）

### 现象
```
E#3  last_state_loaded  {stateId: "state_62a98303", entityCount: 78,
                          source: "workspace/.sharon/state/last_state.json"}
```

引擎**自动加载** `.sharon/state/last_state.json`，把上次的 78 个实体全部读入。

### 后果
- 新任务的 `EntityRepository` 里混杂着：
  - `folder_039632de: "Folder: logs"`
  - `folder_0dfe2280: "Folder: scenes"`
  - `folder_10720163: "Folder: assets"`
  - `folder_2d17fc85: "Folder: characters"`
  - `folder_b0317bdc: "Folder: sessions"`
  - `folder_c1c981ae: "Folder: shoes"`
  - `folder_74505795: "Folder: reports"`
  - `file_589e4e72: "File: erling1.jpg"`
  - `file_12ba7a42: "File: dress2.jpg"`
  - `file_a70321ac: "File: dress1.jpg"`
  - `document_81f5adbb: "Doc: 佛得角.md"`
  - `document_103b3261: "Doc: 社区老年食堂普惠网络提案2.docx"`
  - …… 共 78 个
- 这些**完全无关**的文件污染了 LLM 的 context，让 LLM 分心

### 根因（猜测）
- `WorkflowEngine.initialize()` 调了 state loader
- `loadLastState()` 默认行为是**总是加载**，没有开关
- project_memory 提到 "跨任务状态衔接必须用 lastSystemState"，所以这是设计意图
- **但是**：跨任务衔接应该是**受控的**，不应该"全自动 + 总是加载"

### 修复方案
**方案 A**（推荐）：增加开关 `enableStateLoading: false`（默认）
**方案 B**：清理 `last_state.json` 在新任务开始时
**方案 C**：用 git-style 的 workspace 隔离（每个任务一个 workspace）

---

## 三、问题 2：LLM 未调用工具（🔴 P0）

### 现象
```
E#31  execution_log_entry  build-and-call  output: {hasToolCalls: false, finalResponseLength: 522}
E#115 message              role: assistant  content: "Hey there! I'd love to help you with Python..."
```

**Python 工具根本没用**。LLM 在 build-and-call 阶段就**直接返回了一段泛答**，没有发起 tool_call。

### 后果
- 任务"用 Python 计算 1+2+...+100 的和"，**结果 0**
- 工具存在（`execute_python`）但 LLM 不用
- 验证器只检查"输出非空"，**通过了** — 答案完全是垃圾

### 根因（猜测）
1. **System prompt 没说清楚要主动用工具**
2. **8B 模型本身就倾向于"礼貌反问"而不是直接动手**（English-fine-tuned 模型的常见问题）
3. **System prompt 是英文的**，但用户问中文，模型答英文

### 修复方案
- 改 system prompt：明确告诉 LLM "**用户问计算题就调 execute_python，不要反问**"
- 增加反问检测：识别 "Could you share..." / "I'd love to help..." 等模式
- 在 build-and-call 阶段，如果 LLM 没调工具但任务明显需要工具，**自动重试一次并附上"必须用工具"的提示**

---

## 四、问题 3：答非所问（🔴 P0）

### 现象
```
用户: 用 Python 计算 1+2+...+100 的和
Sharon: "Hey there! I'd love to help you with Python code execution.
         Just let me know what you're working on!
         Could you share:
         1. The Python code you'd like me to run
         2. Any specific problem or question you have..."
```

**5 行内容，0 行答案，0 个工具调用**。

### 根本原因
- LLM 把"用 Python 计算 1+2+...+100 的和"理解为"用户想写 Python 代码" → 反问
- 这是 **8B 通用模型 + 英文对齐** 的典型问题
- 不是引擎 bug，是 LLM 行为问题

### 修复方案
1. **改 system prompt 加固**
2. **答案检测器**：识别反问式回答（"Could you", "I'd love to", "Just let me know"）→ 标记 FAIL
3. **任务前 1 轮预提示**：自动加上"请用工具直接执行，不要反问"

---

## 五、问题 4：验证器过于宽松（🟠 P1）

### 现象
```
E#35  verifier_decision  output_exists    valid: true   hitSource: intermediate
E#36  verifier_decision  output_non_empty valid: true   hitSource: intermediate
E#37  verifier_decision  output_type_match valid: true  hitSource: intermediate
```

3 个验证器都**通过**了，但答案**明显是错的**。

### 根因
- `output_exists`：输出存在 → 通过
- `output_non_empty`：输出非空 → 通过
- `output_type_match`：输出类型对 → 通过
- **没有 "answer correctness" 这一层**

### 修复方案
- 加第 4 层验证器：`answer_meaningful`（检测反问、检测是否包含答案关键词）
- 或者：对**期望数字/事实**类任务，加 `contains_target` 验证器

---

## 六、问题 5：Workspace 扫描过重（🟠 P1）

### 现象
- 78 个实体被自动加载
- 包含完全无关的：`dress1.jpg`, `erling1.jpg`, `佛得角.md`, `社区老年食堂普惠网络提案2.docx`
- 每次任务都扫整个 workspace，浪费 token 和时间

### 根因
- `WorkspaceScanner` 没有白名单/黑名单
- 默认扫所有文件类型
- 8.95B 模型的 context window 浪费在不相关内容上

### 修复方案
1. **白名单模式**：默认只扫 `.md` `.txt` `.json` 等文本
2. **黑名单模式**：默认排除 `.jpg` `.png` `.docx` 等二进制
3. **限制数量**：最多扫 N 个文件（如 20 个）
4. **按任务相关度过滤**：用 `taskContext` + ImportanceScorer 过滤（project_memory 提到过这个能力）

---

## 七、问题 6：端到端延迟过长（🟠 P1）

### 现象
- 总耗时 **19.7s**（一个简单的 Python 计算题）
- 拆分：
  - 初始化: 0.05s ✓
  - 锚点规划: 4.7s（E#5-19）
  - 锚点执行: 14.9s（E#23-116）
    - build-and-call LLM 调用: 7s
    - emit-and-stance + entity 扫: 8s
- **目标应该 < 5s**（直答任务）

### 根因
- **规划阶段 4.7s 太长**：每次都要走 RoutePlanner + AnchorRoutePlanner，即使是无中间锚点
- **LLM 调用 7s 算正常**（8B Q4 on 2080S）
- **emit 阶段 8s 太长**：扫了 78 个 entity

### 修复方案
1. **快速路径**：对"单步直接答"任务，跳过 RoutePlanner
2. **emit 阶段并行**：不要全串行扫 entity
3. **缓存**：同类型任务的 entity 列表可以缓存

---

## 八、问题 7：Workspace 混杂无关文件（🟡 P2）

### 现象
workspace/ 目录里有：
- `characters/`, `rp/`, `scenes/`, `templates/`, `sessions/`（看起来是 roleplay 数据）
- `佛得角.md`（Cape Verde）
- `社区老年食堂普惠网络提案2.docx`（community proposal）
- `images/`, `haaland/`, `shoes/`（图片）
- `test.png`

**和"Python 计算"任务完全无关**。

### 修复方案
- 测试时用一个**干净的 workspace**（只有 README.md）
- 或者：用 git ignore-style 排除

---

## 九、问题 8：Runner 事件订阅字段错（🟡 P2）

### 现象
`sharon-real-task-runner.ts` 里的事件订阅：

```typescript
case 'plan_update':
  steps = ((event.data as any)?.anchorCount) || steps;
  break;
case 'efsm_progress':
  steps = ((event.data as any)?.currentIndex) || steps;
  break;
```

实际事件类型（从 log 看）：
- `plan_update` 字段不对
- `efsm_progress` 字段名是 `currentIndex` ✓（这个对）
- 实际还有更多事件没订阅：`execution_log_entry`, `verifier_decision`, `efsm_graph`, `flow_step`, `thinking`, `done`, `last_state_loaded`, `state_stack_update`

### 修复方案
- 重新读 `AgentEvent` 类型，把所有 event 全订阅
- `llmCalls` 应该用 `execution_log_entry` 里的 `build-and-call` 步骤计数
- `toolCalls` 应该用 `tool_call` 事件（如果有的话，目前没看到）

---

## 十、修复优先级建议

### 第一波（必须修）
| 优先级 | 问题 | 修复点 |
|---|---|---|
| 🔴 P0-1 | 状态污染 | 加 `enableStateLoading` 开关 |
| 🔴 P0-2 | 工具未调用 | 改 system prompt + 加 answer detector |
| 🔴 P0-3 | 答非所问 | 同上 |

### 第二波（应该修）
| 优先级 | 问题 | 修复点 |
|---|---|---|
| 🟠 P1-1 | 验证器宽松 | 加 `answer_meaningful` 层 |
| 🟠 P1-2 | workspace 扫描过重 | 文件类型白名单 + 数量限制 |
| 🟠 P1-3 | 延迟过长 | 快速路径 + 缓存 |

### 第三波（锦上添花）
| 优先级 | 问题 | 修复点 |
|---|---|---|
| 🟡 P2-1 | workspace 混杂 | 测试用干净 workspace |
| 🟡 P2-2 | runner 字段 | 重写事件订阅 |

---

## 十一、跑 50 题时的预期表现

基于这次单题测试，**50 题跑下来的预期**：

| 类别 | 数量 | 预期通过率 | 原因 |
|---|---|---|---|
| single (无工具) | 6 | 80% | datetime/list_dir 类可能 OK |
| single (有工具) | 9 | 10% | LLM 不用工具 |
| multi | 15 | 5% | 工具组合几乎一定挂 |
| multiturn | 10 | 0% | 状态污染 + 工具不调 |
| failure | 10 | 0% | 工具不调就检测不到失败 |
| **总计** | **50** | **~15%** | 7~8 题可能过 |

---

## 十二、下一步行动

### 选项 A：先修第一波 P0 问题，再跑 50 题
- 加 `enableStateLoading: false` 开关
- 改 system prompt 引导工具调用
- 加 answer detector
- **预估：1~2 天**  → 跑 50 题看效果

### 选项 B：直接用 mock LLM 跑完 50 题，先拿到完整数据
- 绕过工具调用问题，看其他维度（事件流、规划、验证器）
- **预估：半天**  → 拿到完整 baseline 数据

### 选项 C：调整测试任务，避开当前 bug
- 去掉所有"需要调工具"的任务，只测"LLM 直答"
- 50 题缩到 15 题
- **预估：2 小时**

**我建议选 A**（最贴近你的目标："先跑真实任务，再发现问题，再优化"）。
