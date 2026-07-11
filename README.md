# Sharon

> **基于状态锚点（State Anchor）与数据实体（Data Entity）的本地小模型工具调用可信框架**

Sharon 是一个面向**本地小模型**（如通过 llama.cpp 部署的 9B/12B 级别模型）的终端 AI Agent 框架。它针对小模型在长工具链任务上**推理不稳定、易偏离、难验证**的痛点，提出一套以"情景状态锚点 + 数据实体"为核心的可信执行架构，将自然语言对话与工具调用任务统一到同一套执行框架中，并通过模块化设计让所有能力（LLM、上下文构造、工具注册、记忆、压缩等）可插拔、可替换、可声明式编排。

![Dashboard](https://trae-api-cn.mchost.guru/api/ide/v1/text_to_image?prompt=Modern%20dark-themed%20dashboard%20showing%20an%20animated%20graph%20with%20nodes%20labeled%201a%2C%202a%2C%203a%2C%201b%20connected%20by%20arrows%2C%20clean%20SVG%20style%2C%20terminal%20aesthetic%2C%20sophisticated%20data%20visualization&image_size=landscape_16_9)

---

## 目录

- [核心理念](#核心理念)
- [为什么是状态锚点 + 数据实体](#为什么是状态锚点--数据实体)
- [架构总览](#架构总览)
- [代码结构](#代码结构)
- [快速开始](#快速开始)
- [运行与配置](#运行与配置)
- [工具集](#工具集)
- [Web Dashboard](#web-dashboard)
- [模块系统](#模块系统)
- [文档索引](#文档索引)
- [测试](#测试)
- [技术栈](#技术栈)
- [设计文档](#设计文档)

---

## 核心理念

Sharon 的设计严格遵循 17 条核心理念（详见 [基于状态锚点和数据实体的本地小模型工具调用可信框架](docs/基于状态锚点和数据实体的本地小模型工具调用可信框架.md)），可以归纳为以下几条主线：

| # | 理念 | 落地形式 |
|---|------|----------|
| 1 | 任务流程是状态锚点的流转（1a → 2a → … → 1b），上一个结果锚点是下个任务的起始锚点 | `WorkflowEngine` 持有 `lastFinalOutput`，跨任务显式注入起始锚点 |
| 2 | 工作目录数据即"实体对象"，关键中间数据落盘 | `EntityRepository` + `FSEntityRepository`（按需同步工作目录） |
| 3 | 锚点规划从两端向中间递归二分 | `AnchorPlanner` + `AnchorRoutePlanner`（DFS in-order） |
| 4 | 工具能力受强验证规则约束 | `ToolRegistrarModule`（schema + 沙箱 dry-run + 签名校验） |
| 5 | 工具任务与自然语言对话统一为同一套框架 | 同一 EFSM 引擎 + 同一套模块；自然语言任务也是锚点流转 |
| 6 | 失败时回退到当前锚点并启动备用路径 | `EFSMDriver` 快照栈 + `onFailureReplan` |
| 7 | 系统为执行主体，LLM 仅在 4 个流式点被调用 | `LlmModule` 是通用工具模块，可在任意步骤被解析调用 |
| 8 | 情景锚点即系统环境状态快照 | `Anchor = { id, name, inputEntities, guard }`，纯声明式 |
| 9-12 | 锚点分析 → 路径规划 → 路线锚点规划 | `AnchorAnalyzer` / `AnchorPlanner` / `AnchorRoutePlanner` |
| 13 | 中间锚点 = 重要实体出现 / 实体发生重要变化 | 路线锚点规划器找到路径中实体变化最大的中间锚点 |
| 14 | 锚点不执行操作，操作由 Transition 承载 | `Transition = { from, to, inputEntity, outputEntity, action, … }` |
| 15 | 每个锚点进入时需通过状态验证器 | `VerifierModule` + `Transition.verifiers` |
| 16 | 失败回退到当前锚点 | `driveEFSM.handleFailure` + 快照恢复 |
| 17 | 执行顺序：从端点依次执行已确认路径 | `driveEFSM` DFS in-order |

> **一句话总结**：把任务建模为「情景状态」的有向图，**锚点声明状态、Transition 承载操作、实体在锚点间流转**，每一步都有验证，失败可回退。

---

## 为什么是状态锚点 + 数据实体

针对本地小模型在长工具链上的固有缺陷，Sharon 的设计假设是：

- **小模型不能信任自己的推理** —— 必须用**显式的状态结构**约束它，而不是依赖自由 ReAct 循环。
- **工具调用 ≠ 自由对话** —— 任何任务（包括"聊两句"）都是一个状态转换，必须能被**结构化验证**。
- **LLM 只是 4 个点上的流式上下文** —— 锚点分析、路径规划、上下文构造、立场变换。其他一切都是确定性逻辑。

由此带来的好处：

1. **可验证**：每个锚点都有 `inputEntities` 约束 + `verifiers`，进入时强制校验。
2. **可回退**：失败时按快照栈恢复到上一个稳定锚点，不污染后续推理。
3. **可解释**：任务执行过程是一个有向图（EFSM），可以在 Dashboard 中实时可视化。
4. **可声明**：工作流是"步骤→调用某模块某能力"的声明式序列，不绑定具体实现。
5. **跨任务衔接**：上一任务的 `final_output` 实体自动注入下一任务的起始锚点（理念 1），长期任务有连续性。

---

## 架构总览

```
┌──────────────────────────────────────────────────────────────────┐
│                          启动层 (cli.ts)                          │
│           new WorkflowEngine(config) → 启动 Dashboard            │
├──────────────────────────────────────────────────────────────────┤
│                       编排层 (WorkflowEngine)                     │
│   • 持有 ModuleRegistry (能力供给)                                │
│   • 驱动 EFSM 状态机 (锚点 1a → 2a → ... → 1b 流转)             │
│   • 调度模块完成每一步 (LLM/实体/上下文/工具/...)                 │
│   • 管理快照栈 / 回退 / 备用路径 (理念 6)                        │
│   • 持有 lastFinalOutput (跨任务衔接，理念 1)                    │
├──────────────────────────────────────────────────────────────────┤
│                      能力层 (可插拔模块)                          │
│   LlmModule        ContextBuilderModule   EntityModule           │
│   WorkspaceSync    AnchorAnalyzerModule   AnchorPlannerModule    │
│   ToolModule       ToolRegistrarModule    VerifierModule         │
│   SnapshotModule   StanceModule           SessionModule          │
│   CompactionModule SkillModule            PromptModule           │
├──────────────────────────────────────────────────────────────────┤
│                       执行层 (workflow)                           │
│   EFSMDriver          (整体任务流程)                              │
│   anchorInnerLoop     (单锚点内部 tool-call 循环)                 │
│   transitionAction    (Transition.action 工厂)                    │
├──────────────────────────────────────────────────────────────────┤
│                       表现层 (TUI / Dashboard)                    │
│   StreamAssembler   TerminalRenderer   Theme   Markdown   OSC8   │
│   DashboardServer   (SSE 推送 EFSM 实时可视化)                    │
└──────────────────────────────────────────────────────────────────┘
```

**分层职责**：

- **编排层**只做编排（驱动状态机、调度模块、管理快照），不写业务逻辑。
- **能力层**每个模块实现 `SharonModule` 契约（`name` + `initialize` + `destroy`），通过 `ModuleRegistry` 解析，**不 import 具体类**。
- **执行层**是声明式工作流（`anchorInnerLoop` / `transitionAction`），步骤通过 `ctx.resolve(capability)` 拿到模块实例。
- **表现层**包含终端 TUI 和 Web Dashboard，两者订阅同一份 `AgentEvent` 流。

---

## 代码结构

```
sharon/
├── docs/                              # 设计文档
│   ├── 基于状态锚点和数据实体的本地小模型工具调用可信框架.md   # 17 条设计理念
│   ├── 重构方案-模块化可信架构.md                              # 模块化重构方案
│   ├── 本地小模型长工具链解决方案的思考.md
│   ├── 对于逻辑推理可信框架的思考.md
│   └── REMOTE_USAGE.md
├── src/
│   ├── cli.ts                         # 启动入口
│   ├── index.ts                       # 公共 API 导出
│   ├── core/
│   │   ├── workflow-engine.ts         # 顶层编排者
│   │   ├── agent.ts                   # 薄门面 (兼容旧消费者)
│   │   ├── module-registry.ts         # 模块注册中心
│   │   ├── api-client.ts              # llama.cpp OpenAI 兼容客户端
│   │   ├── tool-manager.ts            # 工具管理
│   │   ├── builtin-tools.ts           # 内置工具
│   │   ├── web-tools.ts               # Web 工具
│   │   ├── session-manager.ts         # 会话管理
│   │   ├── memory-manager.ts          # 记忆系统
│   │   ├── memory-tools.ts            # 记忆工具工厂
│   │   ├── prompt-builder.ts          # 系统提示词构建
│   │   ├── compaction.ts              # 长对话压缩
│   │   ├── skill-manager.ts           # 技能管理
│   │   ├── bundled-skills.ts          # 内置技能
│   │   ├── flow-display.ts            # 流程显示
│   │   ├── dashboard-server.ts        # Web Dashboard (SSE + SVG)
│   │   ├── anchor/                    # 锚点 EFSM 内核
│   │   │   ├── types.ts               # 核心类型 (Anchor/Transition/Entity)
│   │   │   ├── anchor-analyzer.ts     # 锚点实体分析 (理念 9)
│   │   │   ├── anchor-planner.ts      # 路径规划 (理念 11)
│   │   │   ├── anchor-route-planner.ts# 路线锚点规划 (理念 12)
│   │   │   ├── route-planner.ts       # 路径规划实现
│   │   │   ├── anchor-context.ts      # 锚点上下文
│   │   │   ├── entity-parser.ts       # 实体解析
│   │   │   ├── entity-repository.ts   # 实体仓库接口
│   │   │   ├── fs-entity-repository.ts# 文件系统实体仓库
│   │   │   ├── workspace-scanner.ts   # 工作目录扫描
│   │   │   ├── importance-scorer.ts   # 实体重要性评分
│   │   │   └── stance-transformer.ts  # 系统立场转换
│   │   └── modules/                   # 通用能力模块
│   │       ├── llm-module.ts
│   │       ├── entity-module.ts
│   │       ├── context-builder-module.ts
│   │       ├── anchor-analyzer-module.ts
│   │       ├── anchor-planner-module.ts
│   │       ├── tool-registrar-module.ts
│   │       ├── verifier-module.ts
│   │       ├── snapshot-module.ts
│   │       ├── stance-module.ts
│   │       └── workspace-sync-module.ts
│   ├── types/                         # 公共类型定义
│   └── ui/                            # TUI 表现层
│       ├── tui.ts                     # 主 TUI
│       ├── stream-assembler.ts
│       ├── terminal-renderer.ts
│       ├── render-manager.ts
│       ├── theme.ts
│       ├── markdown.ts
│       ├── ansi.ts
│       ├── osc8-hyperlinks.ts
│       └── native-stream-output.ts
├── workflow/                          # 声明式工作流
│   ├── engine/
│   │   └── efsm-driver.ts             # EFSM 状态机驱动
│   ├── workflows/
│   │   ├── anchor-inner-loop.ts       # 单锚点内部循环
│   │   └── transition-action.ts       # Transition.action 工厂
│   ├── steps/                         # 工作流步骤
│   │   ├── receive-input.ts
│   │   ├── build-prompt.ts
│   │   ├── call-api.ts
│   │   ├── execute-tools.ts
│   │   ├── emit-response.ts
│   │   └── check-compact.ts
│   ├── types.ts
│   └── index.ts
├── images/                            # 文档插图
├── workspace/                         # 工作目录 (任务执行区, .gitignore)
├── .sharon/                           # 运行期数据 (记忆/会话, .gitignore)
├── package.json
├── tsconfig.json
├── vitest.config.ts
└── README.md
```

---

## 快速开始

### 1. 准备本地模型服务

Sharon 通过 OpenAI 兼容 API 与本地 llama.cpp 服务器通信。推荐使用 [llama.cpp](https://github.com/ggerganov/llama.cpp) 或 [ollama](https://ollama.com/) 启动一个兼容服务：

```bash
# 方式一：llama.cpp server（推荐）
./llama-server -m model.gguf -c 32768 --port 7080

# 方式二：ollama（自动兼容 OpenAI API）
ollama serve  # 默认 :11434
```

> 远程调用配置详见 [docs/REMOTE_USAGE.md](docs/REMOTE_USAGE.md)。

### 2. 安装与运行

```bash
# 克隆仓库
git clone https://github.com/77sharp/sharon.git
cd sharon

# 安装依赖
npm install

# 启动 TUI
npx tsx src/cli.ts
```

启动后会在终端中看到类似下面的欢迎界面，输入任务描述即可触发 EFSM 状态机：

```
Sharon · 状态锚点 EFSM · v1.0
─────────────────────────────────
> 下载平底鞋的图片
  [1a] ○ 起始锚点
  [2a] ● 数据分析
  [3a] ○ 工具执行
  [1b] ✓ 完成
```

### 3. 启用 Dashboard（可选）

```bash
SHARON_DASHBOARD=on npx tsx src/cli.ts
# 浏览器访问 http://localhost:7890
```

---

## 运行与配置

### 启动命令

```bash
npx tsx src/cli.ts
```

> 不需要预编译 —— `tsx` 直接运行 TypeScript 源码。

### 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `SHARON_API_URL` | `http://127.0.0.1:7080` | LLM API 地址（OpenAI 兼容） |
| `SHARON_MODEL` | 自动获取 | 默认模型名 |
| `SHARON_COMPACTION_ENABLED` | `true` | 是否启用长对话压缩 |
| `SHARON_CONTEXT_WINDOW` | `16384` | 上下文窗口大小（tokens） |
| `SHARON_MEMORY_ENABLED` | `true` | 是否启用记忆系统 |
| `SHARON_MEMORY_DIR` | — | 记忆存储目录 |
| `SHARON_WORKSPACE_DIR` | `./workspace` | 工作空间目录（任务执行区） |
| `SHARON_TOOL_TIMEOUT` | `30000` | 工具执行超时（毫秒） |
| `SHARON_TOOL_MAX_RETRIES` | `0` | 工具最大重试次数 |
| `SHARON_DASHBOARD` | `off` | 启用 Dashboard（设为 `on`） |
| `SHARON_DASHBOARD_PORT` | `7890` | Dashboard 端口（被占用时自动清理） |

### 库使用

Sharon 也提供公共 API，可在你的项目中以编程方式使用：

```typescript
import { WorkflowEngine, Agent, builtInTools } from 'sharon';

const engine = new WorkflowEngine({
  apiUrl: 'http://127.0.0.1:7080',
  defaultModel: 'Qwen3.5-9B-Q4_K_M',
});

const agent = new Agent(engine);
await agent.initialize();

const result = await agent.run('搜集佛得角的资料，写一个 md 文档');
console.log(result);
```

---

## 工具集

### 内置工具 (`src/core/builtin-tools.ts`)

| 工具 | 说明 |
|------|------|
| `execute_shell_command` | 执行 shell 命令 |
| `get_current_time` | 获取当前时间 |
| `read_file` | 读取文件 |
| `write_file` | 写入文件 |
| `list_directory` | 列出目录内容 |
| `execute_python` | 执行 Python 代码 |

### Web 工具 (`src/core/web-tools.ts`)

| 工具 | 说明 |
|------|------|
| `web_search` | 多引擎搜索（DuckDuckGo / Bing / Baidu） |
| `web_fetch` | 抓取网页内容 |

### 工具自创 (ToolRegistrarModule)

Sharon 支持 Agent **自创工具**——但必须通过 `ToolRegistrarModule` 的强验证规则才能注册：

1. Schema 校验（Zod）
2. 沙箱 dry-run 测试
3. 能力边界检查
4. 来源签名校验

通过验证后才会发出 `tool_registered` 实体；否则发出 `tool_registration_rejected` 实体。

---

## Web Dashboard

![Dashboard](https://trae-api-cn.mchost.guru/api/ide/v1/text_to_image?prompt=Modern%20dark-themed%20dashboard%20visualizing%20a%20state%20machine%20with%20nodes%20labeled%20in%20Chinese%20connected%20by%20arrows%2C%20clean%20SVG%20graph%2C%20showing%20anchor%20planning%20tree%20with%20depth%20levels&image_size=landscape_16_9)

`src/core/dashboard-server.ts` 提供一个**纯前端 EFSM 实时可视化**：

- 端口：`7890`（可由 `SHARON_DASHBOARD_PORT` 覆盖）
- 协议：SSE（Server-Sent Events）单向推送
- 渲染：纯 SVG，**零外部依赖**
- 特性：事件缓存 + 新客户端重放

**启动**：

```bash
SHARON_DASHBOARD=on npx tsx src/cli.ts
# 浏览器打开 http://localhost:7890
```

**功能**：

- 实时显示锚点规划树（1a → 2a/3a → 1b）
- 节点状态变化（pending / active / failed / done）
- 实体更新（user_input / intermediate_data / final_output 等）
- 状态验证结果
- 失败回退可视化

**端口冲突处理**：Dashboard 启动时会通过 `lsof -ti :7890` 自动检测端口占用，`kill -9` 终止占用进程后重启（最多 3 次重试）。

---

## 模块系统

Sharon 的所有能力都以**可插拔模块**的形式存在。`SharonModule` 契约：

```typescript
export interface IModule {
  readonly name: string;
  initialize?(ctx: ModuleContext): Promise<void>;
  destroy?(): Promise<void>;
}
```

### 内置模块

| 模块 | 名称 | 能力 |
|------|------|------|
| `LlmModule` | `llm` | 通用 LLM 调用（流式 + 非流式） |
| `ContextBuilderModule` | `context-builder` | 从实体构造 LLM 上下文 |
| `EntityModule` | `entity` | 实体仓库（内存 + 磁盘） |
| `WorkspaceSyncModule` | `workspace-sync` | 工作目录 → 实体同步 |
| `AnchorAnalyzerModule` | `anchor-analyzer` | 锚点实体分析（理念 9） |
| `AnchorPlannerModule` | `anchor-planner` | 锚点路径规划（理念 11） |
| `ToolModule` | `tools` | 工具注册与执行 |
| `ToolRegistrarModule` | `tool-registrar` | 工具自创强验证 |
| `VerifierModule` | `verifier` | 状态验证器（理念 15） |
| `SnapshotModule` | `snapshot` | 状态快照与回退 |
| `StanceModule` | `stance` | 系统立场实体管理 |
| `SessionModule` | `session` | 会话与消息管理 |
| `CompactionModule` | `compaction` | 长对话压缩 |
| `SkillModule` | `skill` | 技能注册与发现 |
| `PromptModule` | `prompt` | 系统提示词构建 |
| `ApiModule` | `api` | API 客户端封装 |

### 模块解析

工作流步骤不直接 `import` 具体类，而是通过 `ctx.resolve(capability)` 拿到模块实例：

```typescript
// 声明式工作流示例
const step = async (ctx: WorkflowContext) => {
  const llm = ctx.resolve<LlmModule>('llm');
  const entities = ctx.resolve<EntityModule>('entity');

  const stream = await llm.stream({ prompt: '...' });
  for await (const chunk of stream) {
    // ...
  }
  return { action: 'continue' };
};
```

---

## 文档索引

| 文档 | 内容 |
|------|------|
| [基于状态锚点和数据实体的本地小模型工具调用可信框架](docs/基于状态锚点和数据实体的本地小模型工具调用可信框架.md) | **核心设计文档**：17 条设计理念、状态锚点 EFSM 架构 |
| [重构方案-模块化可信架构](docs/重构方案-模块化可信架构.md) | 模块化架构重构方案、SharonModule 契约 |
| [本地小模型长工具链解决方案的思考](docs/本地小模型长工具链解决方案的思考.md) | 小模型长工具链问题的思考 |
| [对于逻辑推理可信框架的思考](docs/对于逻辑推理可信框架的思考.md) | 推理可信性的设计思考 |
| [REMOTE_USAGE.md](docs/REMOTE_USAGE.md) | llama.cpp 远程调用配置说明 |

---

## 测试

Sharon 拥有完整的单元测试覆盖：

- **测试文件**：23 个
- **测试用例**：~220 个

运行测试：

```bash
npx vitest run
```

持续监听模式：

```bash
npx vitest
```

测试覆盖范围：

- 锚点 EFSM 内核（`anchor/`）
- 模块系统（`modules/`）
- 工作流引擎（`workflow/`）
- Agent 与引擎（`agent.ts`、`workflow-engine.ts`）
- API 客户端、会话、记忆、压缩、工具管理

---

## 技术栈

| 类别 | 技术 | 用途 |
|------|------|------|
| 运行时 | Node.js >= 22 | 运行环境 |
| 语言 | TypeScript (ES2022) | 类型安全开发 |
| 测试 | Vitest | 单元测试 |
| LLM 后端 | OpenAI 兼容 API | llama.cpp / ollama / vLLM 等 |
| HTTP | 原生 fetch | 与 LLM 服务通信 |
| 终端渲染 | 自研 TerminalRenderer | 流式终端输出 |
| 协议 | SSE | Dashboard 实时推送 |
| 图形 | 纯 SVG | Dashboard 零依赖渲染 |

---

## 设计文档

如果你想深入理解 Sharon 的设计动机与原理，请按以下顺序阅读：

1. **[基于状态锚点和数据实体的本地小模型工具调用可信框架](docs/基于状态锚点和数据实体的本地小模型工具调用可信框架.md)** —— 一切设计的基础，理解 17 条理念
2. **[重构方案-模块化可信架构](docs/重构方案-模块化可信架构.md)** —— 当前代码的架构蓝图
3. **[本地小模型长工具链解决方案的思考](docs/本地小模型长工具链解决方案的思考.md)** —— 为什么要这样设计
4. **[对于逻辑推理可信框架的思考](docs/对于逻辑推理可信框架的思考.md)** —— 推理可信性的设计哲学

---

## License

MIT
