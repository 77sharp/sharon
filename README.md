# Sharon - TUI AI Agent

一个基于 **llama.cpp 服务器** 驱动的终端 AI Agent，具备完整的工具调用（Tool Calling）、技能系统（Skills）、记忆系统（Memory）和对话压缩（Compaction）能力。

## 目录

- [项目概览](#项目概览)
- [技术栈](#技术栈)
- [架构设计](#架构设计)
- [核心模块](#核心模块)
  - [Agent 核心引擎](#agent-核心引擎)
  - [API 客户端](#api-客户端)
  - [工具管理系统](#工具管理系统)
  - [会话管理](#会话管理)
  - [提示词构建器](#提示词构建器)
  - [记忆系统](#记忆系统)
  - [任务规划系统](#任务规划系统)
  - [对话压缩系统](#对话压缩系统)
  - [技能系统](#技能系统)
- [TUI 终端界面](#tui-终端界面)
- [内置工具清单](#内置工具清单)
- [内置技能清单](#内置技能清单)
- [类型系统](#类型系统)
- [配置说明](#配置说明)
- [安装与使用](#安装与使用)
- [开发指南](#开发指南)
- [测试](#测试)

---

## 项目概览

Sharon 是一个运行在终端中的 AI 助手，通过 OpenAI 兼容 API 与本地 llama.cpp 服务器通信。它不是简单的聊天机器人，而是一个**具备自主执行能力的 Agent**：

- **工具调用**：AI 可以主动调用 Shell 命令、读写文件、搜索网页、执行 Python 代码等
- **技能系统**：内置代码审查、Git 提交、代码解释、调试、测试生成等高级技能
- **记忆系统**：跨会话持久化用户偏好、项目上下文和关键决策
- **任务规划**：将复杂任务分解为可追踪的步骤
- **对话压缩**：自动管理长对话的上下文窗口，防止超出模型限制
- **流式输出**：实时显示 AI 的思考和回复过程
- **自适应主题**：自动检测终端背景色，切换深色/浅色配色方案

---

## 技术栈

| 类别 | 技术 | 用途 |
|------|------|------|
| 运行时 | Node.js >= 22 | 运行环境 |
| 语言 | TypeScript (ES2022) | 类型安全开发 |
| 构建 | tsc | TypeScript 编译 |
| UI 渲染 | 自研 TerminalRenderer | 命令式终端渲染引擎（参考 pi-tui） |
| ANSI 处理 | 自研 | 文本换行、宽度计算、Markdown 渲染、OSC8 超链接 |
| HTTP | 原生 fetch API | 与 llama.cpp 通信 |
| 参数验证 | Zod v4 | 工具输入参数 Schema 验证 |
| 测试 | Vitest | 单元测试 |

### 关键依赖

```json
{
  "dependencies": {
    "@mariozechner/pi-tui": "^0.65.2",   // TUI 框架参考
    "chalk": "^5.6.2",                    // 终端颜色
    "commander": "^14.0.3",               // CLI 参数解析
    "ink": "^7.0.2",                     // React 终端渲染（备用）
    "ora": "^8.2.0",                     // 加载动画
    "react": "^19.2.6",                  // React（备用 UI）
    "zod": "^4.3.6"                      // Schema 验证
  }
}
```

---

## 架构设计

### 整体架构图

```
┌─────────────────────────────────────────────────────────────┐
│                        用户 (User)                          │
└───────────────────────────┬─────────────────────────────────┘
                            │ 输入/输出
                            ▼
┌─────────────────────────────────────────────────────────────┐
│                    TUI (终端用户界面)                         │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐  ┌──────────────┐ │
│  │Terminal  │  │Stream    │  │Theme     │  │Markdown/ANSI │ │
│  │Renderer  │  │Assembler │  │Manager   │  │Renderer      │ │
│  └────┬─────┘  └────┬─────┘  └────┬─────┘  └──────┬───────┘ │
│       └──────────────┴────────────┴───────────────┘          │
└───────────────────────────┬─────────────────────────────────┘
                            │ 事件驱动
                            ▼
┌─────────────────────────────────────────────────────────────┐
│                    Agent (核心引擎)                          │
│                                                             │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐  ┌────────────┐  │
│  │ApiClient │  │ToolMgr   │  │Session   │  │Prompt      │  │
│  │(HTTP通信)│  │(工具管理)│  │Manager   │  │Builder     │  │
│  └────┬─────┘  └────┬─────┘  └────┬─────┘  └──────┬─────┘  │
│       │              │             │               │         │
│  ┌────┴─────┐  ┌────┴─────┐  ┌────┴─────┐  ┌──────┴─────┐  │
│  │Memory    │  │Skill     │  │Task      │  │Compaction   │  │
│  │Manager   │  │Manager   │  │Manager   │  │Manager      │  │
│  │(记忆系统)│  │(技能系统)│  │(任务规划)│  │(对话压缩)   │  │
│  └──────────┘  └──────────┘  └──────────┘  └──────────────┘  │
└───────────────────────────┬─────────────────────────────────┘
                            │ HTTP / SSE
                            ▼
┌─────────────────────────────────────────────────────────────┐
│              llama.cpp Server (外部服务)                      │
│          管理界面 :7333  |  推理 API :7080                   │
│           OpenAI 兼容 API (chat/completions, models)          │
└─────────────────────────────────────────────────────────────┘
```

### 对话循环（Agent Loop）

```
用户输入消息
    │
    ▼
┌─────────────────┐
│ 1. 添加到会话历史 │
└────────┬────────┘
         ▼
┌─────────────────┐
│ 2. 构建系统提示词 │  ← 注入: 身份 + 环境 + 工具列表 + 记忆 + 任务 + 技能
└────────┬────────┘
         ▼
┌─────────────────┐
│ 3. 检查上下文用量 │  → 超阈值? → 自动压缩(微压缩→完整压缩)
└────────┬────────┘
         ▼
┌─────────────────┐
│ 4. 调用 AI API   │  ← 流式 SSE 或非流式请求
└────────┬────────┘
         ▼
    ┌────┴────┐
    │响应类型? │
    └────┬────┘
         │
    ┌────┴────────┐
    │ 工具调用?    │──── 是 ──→ 解析参数 → 执行工具 → 结果加入会话 → 回到步骤 2
    └────┬────────┘              (最多 maxToolRounds 轮)
         │ 否
         ▼
    ┌────┴────────┐
    │ 普通文本?    │──── 是 ──→ 显示给用户 → 结束
    └─────────────┘
```

### 项目文件结构

```
sharon/
├── src/
│   ├── types/                        # 类型定义层
│   │   ├── api.ts                    # OpenAI API 兼容类型（Message, ToolCall, ChatCompletion 等）
│   │   ├── agent.ts                  # Agent 内部类型（AgentTool, ToolResult, Session, TaskItem 等）
│   │   ├── skill.ts                  # 技能系统类型（SkillDefinition, SkillContext, SkillResult）
│   │   ├── compaction.ts             # 对话压缩类型（CompactionStrategy, CompactionConfig, TokenEstimate）
│   │   ├── memory.ts                 # 记忆系统类型（MemoryEntry, MemorySearchResult, MemoryType）
│   │   └── index.ts                  # 类型统一导出
│   │
│   ├── core/                         # 业务逻辑层
│   │   ├── agent.ts                  # ★ Agent 核心 - 整合所有子系统的主类
│   │   ├── api-client.ts             # API 客户端 - 与 llama.cpp 的 HTTP/SSE 通信
│   │   ├── tool-manager.ts           # 工具管理器 - 注册、验证、执行、超时、重试
│   │   ├── session-manager.ts        # 会话管理器 - 消息历史、多会话支持
│   │   ├── prompt-builder.ts         # 提示词构建器 - 模块化 Section 拼接系统
│   │   ├── memory-manager.ts         # 记忆管理器 - 长期/短期记忆的读写搜索
│   │   ├── memory-tools.ts           # 记忆工具 - 将记忆能力封装为 AgentTool
│   │   ├── planning-tools.ts         # 规划工具 - 任务创建/更新/列表/删除
│   │   ├── compaction.ts             # 压缩管理器 - 微压缩/完整压缩/自动压缩
│   │   ├── skill-manager.ts          # 技能管理器 - 技能注册/查找/执行/别名
│   │   ├── bundled-skills.ts         # 内置技能集合（7 个预置技能）
│   │   ├── builtin-tools.ts          # 内置基础工具（6 个核心工具）
│   │   └── web-tools.ts              # 网络工具（网页搜索 + 网页抓取）
│   │
│   ├── ui/                           # 用户界面层
│   │   ├── tui.ts                    # ★ TUI 主控 - 布局、事件处理、输入处理、渲染调度
│   │   ├── terminal-renderer.ts      # 终端渲染器 - 双缓冲、增量更新、60fps 刷新
│   │   ├── stream-assembler.ts       # 流式文本组装器 - SSE delta 拼接
│   │   ├── native-stream-output.ts   # 原生流式输出
│   │   ├── render-manager.ts         # 渲染管理器
│   │   ├── theme.ts                  # 主题系统 - 深色/浅色自适应、RGB 配色方案
│   │   ├── ansi.ts                   # ANSI 工具 - 文本换行、可见宽度、剥离控制码
│   │   ├── markdown.ts               # Markdown 渲染器 - 终端内渲染 Markdown
│   │   ├── osc8-hyperlinks.ts        # OSC8 超链接 - 终端可点击链接
│   │   └── components/               # React 组件（备用 UI）
│   │       ├── App.tsx
│   │       ├── ChatLog.tsx
│   │       ├── UserMessage.tsx
│   │       ├── AssistantMessage.tsx
│   │       ├── ToolExecution.tsx
│   │       ├── StreamingContainer.tsx
│   │       ├── InputArea.tsx
│   │       └── StatusBar.tsx
│   │
│   ├── cli.ts                        # ★ 应用入口 - 初始化 Agent + 注册工具 + 启动 TUI
│   └── index.ts                      # 库导出入口 - 统一导出所有公共 API
│
├── dist/                             # 编译输出
├── .sharon/memory/                   # 记忆数据目录
│   └── MEMORY.md                     # 长期记忆入口点
├── package.json
├── tsconfig.json                     # TypeScript 配置 (ES2022, React JSX, strict mode)
├── vitest.config.ts                  # 测试配置 (Vitest + V8 coverage)
├── docs/                             # 项目文档
│   ├── API_USAGE.md                  # API 使用说明
│   ├── sharon说明文档.md              # 中文说明文档
│   └── 说明文档/
│       └── sharon环境作用方式.md      # 环境配置说明
└── REMOTE_USAGE.md                   # 远程调用说明
```

---

## 核心模块

### Agent 核心引擎

**文件**: [`src/core/agent.ts`](src/core/agent.ts)

Agent 是整个系统的核心协调者，整合所有子系统并实现完整的对话循环。

**职责**:
- 管理对话循环（发送消息 → 处理工具调用 → 返回响应，最多 `maxToolRounds` 轮）
- 动态构建系统提示词（注入记忆、任务状态、工具信息、技能列表）
- 自动压缩长对话（防止超出模型上下文窗口）
- 子系统的启用/禁用控制（记忆、规划、压缩均可独立开关）
- 通过事件系统与 UI 层解耦通信
- 中断控制（`AbortController` 支持用户取消正在进行的操作）

**关键方法**:

| 方法 | 说明 |
|------|------|
| `sendMessage(msg)` | 非流式对话循环，返回完整响应文本 |
| `sendMessageStream(msg)` | 流式对话循环，逐块 yield 内容/工具调用事件 |
| `initialize()` | 异步初始化，查询服务器当前加载的模型 |
| `switchModel(name)` | 热切换模型（同时更新服务器和本地配置） |
| `abort()` | 中断当前正在进行的操作 |
| `onEvent(handler)` | 注册事件监听器，返回取消订阅函数 |

**事件类型**:

| 事件 | 触发时机 | 数据 |
|------|----------|------|
| `thinking` | Agent 开始思考 | null |
| `stream_delta` | 收到流式文本增量 | `{ text }` |
| `stream_end` | 流式输出结束 | `{ hasToolCalls, fullContent }` |
| `tool_call` | AI 请求调用工具 | `{ name, arguments }` |
| `tool_result` | 工具执行完成 | `{ name, success, result }` |
| `tool_output` | 工具实时输出 | `{ id, name, stream, data }` |
| `error` | 发生错误 | 错误信息字符串 |
| `done` | 对话循环完成 | null |

**文本格式工具调用解析**:

Sharon 支持 XML 格式的文本内嵌工具调用（兼容不支持原生 function calling 的模型）：

```xml
<function=web_search>
  <parameter=query>latest TypeScript features</parameter>
  <parameter=max_results>5</parameter>
</function>

<skill=code-review>src/core/agent.ts</skill>
```

---

### API 客户端

**文件**: [`src/core/api-client.ts`](src/core/api-client.ts)

封装与 llama.cpp 服务器的所有 HTTP 交互，基于 OpenAI 兼容 API 格式。

**功能**:
- `getStatus()` - 获取服务器运行状态和当前模型
- `getModels()` - 获取可用模型列表
- `switchModel(modelName)` - 热切换模型
- `chat(request)` - 非流式聊天补全
- `chatStream(request)` - 流式聊天补全（AsyncGenerator，SSE 协议）
- `buildMessages(...)` - 组装完整消息列表

**关键技术细节**:
- **Snake_Case ↔ camelCase 自动转换**：API 使用 snake_case，内部使用 camelCase，自动双向转换
- **SSE 流式解析**：手动解析 `data:` 行，支持文本增量 (`content`) 和工具调用增量 (`toolCalls`) 的交错传输
- **工具调用流式重组**：将分散的 `tool_call_start` / `tool_call_delta` / `tool_call_end` 事件正确组装

---

### 工具管理系统

**文件**: [`src/core/tool-manager.ts`](src/core/tool-manager.ts)

管理工具的完整生命周期：注册 → 验证 → 执行 → 格式转换。

**三层参数验证机制**:
1. **Zod Schema 验证** - 类型和结构校验
2. **枚举值验证** - 检查参数是否在允许范围内
3. **自定义业务验证** - 工具特定的逻辑校验

**执行保障**:
- **超时控制**：每个工具默认 30 秒超时（可配置），通过 `Promise.race` 实现
- **重试机制**：支持指数退避重试，仅对 `retryable: true` 的错误重试
- **取消信号**：通过 `AbortSignal` 支持中断正在执行的工具
- **实时输出**：`onStdout` / `onStderr` 回调支持工具执行的流式展示

**API 格式转换**：
自动将内部 `AgentTool` 定义转换为 OpenAI API 所需的 `Tool` 格式，包括必需参数推断。

---

### 会话管理

**文件**: [`src/core/session-manager.ts`](src/core/session-manager.ts)

管理对话消息历史和会话配置。

**SessionManager 功能**:
- 消息增删查（`addMessage`, `getMessages`, `clearMessages`, `replaceMessages`）
- 配置更新（`updateConfig`）- 支持热更新模型、温度等参数
- 消息筛选（`getLastNMessages`, `getMessagesByRole`, `getToolResultCount`）
- Token 粗略估算（`estimateTokenCount`）

**SessionStore 功能**:
- 多会话集中管理（`create`, `get`, `remove`, `getAll`）

**工厂函数**:
- `createUserMessage(content)` - 创建用户消息
- `createAssistantMessage(content, toolCalls?)` - 创建助手消息（含工具调用）
- `createToolResultMessage(toolCallId, result)` - 创建工具结果消息

---

### 提示词构建器

**文件**: [`src/core/prompt-builder.ts`](src/core/prompt-builder.ts)

模块化的系统提示词构建系统，采用 **Section 优先级排序** 设计模式。

**Section 优先级约定**:

| 优先级 | Section 名称 | 内容 |
|--------|-------------|------|
| 10 | identity | AI 身份定义和核心原则 |
| 20 | environment | 当前模型、工作目录、日期 |
| 30 | tool_guidance | 可用工具列表和使用规范（含 XML 调用格式说明） |
| 40 | memory_guidance | 记忆系统使用指引（条件注入） |
| 50 | planning_guidance | 任务规划工作流程（条件注入） |
| 60 | system_reminders | 通用行为提醒和安全规则 |
| 70 | language | 输出语言设置 |

**特性**:
- 每个 Section 支持静态字符串或动态函数（同步/异步）
- 空内容 Section 自动跳过
- 同名 Section 替换更新（而非重复添加）
- 单例模式确保全局唯一构建器实例

**便捷入口函数** `buildSystemPrompt(options)` 自动完成所有 Section 的组装。

---

### 记忆系统

**文件**: [`src/core/memory-manager.ts`](src/core/memory-manager.ts), [`src/core/memory-tools.ts`](src/core/memory-tools.ts), [`src/types/memory.ts`](src/types/memory.ts)

分层记忆系统，支持跨会话持久化信息。

**文件结构**:
```
.sharon/memory/
├── MEMORY.md              # 长期记忆入口点（自动截断保护）
└── memory/
    ├── 2026-06-22.md      # 今日笔记
    ├── 2026-06-21.md      # 昨日笔记
    └── ...
```

**记忆类型分类**:

| 类型 | 用途 | 示例 |
|------|------|------|
| `user` | 用户偏好、角色、沟通风格 | "用户喜欢简洁的回答" |
| `feedback` | 反馈、改进建议 | "不要在回答前加前缀" |
| `project` | 项目上下文、架构决策 | "使用 TypeScript + Express" |
| `reference` | 外部引用、文档指针 | "API 文档地址: ..." |

**存储范围**:

| 范围 | 存储位置 | 适用场景 |
|------|----------|----------|
| `long-term` | MEMORY.md | 持久事实、用户偏好、关键决策 |
| `short-term` | 每日笔记 (YYYY-MM-DD.md) | 临时观察、当前会话上下文 |

**4 个记忆工具**:

| 工具 | 功能 |
|------|------|
| `memory_save` | 保存记忆（指定类型和存储范围） |
| `memory_search` | 关键词搜索（长期+短期，按相关度排序） |
| `memory_read` | 读取指定记忆文件（支持行范围） |
| `memory_list` | 列出所有记忆文件及元数据 |

**搜索机制**:
- 基于关键词的全文匹配
- 自动去除英文停用词
- 相关度 = 匹配关键词数 / 总关键词数
- 同时搜索 MEMORY.md 和每日笔记

**安全措施**:
- MEMORY.md 最大 200 行 / 25KB，超出自动截断
- 截断时追加警告提示

---

### 任务规划系统

**文件**: [`src/core/planning-tools.ts`](src/core/planning-tools.ts)

为复杂多步任务提供结构化管理能力。

**任务生命周期**:
```
pending → in_progress → completed
                       └→ failed
```

**优先级**: `high` > `medium` > `low`

**4 个规划工具**:

| 工具 | 功能 |
|------|------|
| `task_create` | 创建新任务（指定内容和优先级） |
| `task_update` | 更新任务状态（标记进行中/完成/失败） |
| `task_list` | 列出任务（可按状态筛选） |
| `task_remove` | 删除指定任务 |

**TaskManager 特性**:
- 全局单例，跨对话保持任务状态
- 按优先级排序（high > medium > low）
- `getSummary()` 生成格式化摘要，用于注入系统提示词
- 完成时自动记录时间戳

---

### 对话压缩系统

**文件**: [`src/core/compaction.ts`](src/core/compaction.ts), [`src/types/compaction.ts`](src/types/compaction.ts)

防止长对话超出模型的上下文窗口限制。

**三种压缩策略**:

| 策略 | 方式 | 重量级 | AI 调用 |
|------|------|--------|---------|
| **micro（微压缩）** | 清除超过 TTL 的旧工具结果，替换为占位符 | 轻 | 不需要 |
| **full（完整压缩）** | 调用 AI 将旧对话总结为摘要 | 重 | 需要 |
| **auto（自动）** | 先尝试微压缩，不够再完整压缩 | 自适应 | 按需 |

**默认配置**（适用于 8K 上下文窗口）:

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `contextWindowSize` | 8192 | 上下文窗口大小 |
| `autoCompactBufferTokens` | 1500 | 自动压缩触发缓冲区 |
| `warningBufferTokens` | 2000 | 警告提示缓冲区 |
| `microCompactTTLMinutes` | 5 | 微压缩 TTL（分钟） |
| `microCompactKeepRecent` | 3 | 始终保留最近 N 条工具结果 |
| `fullCompactKeepRecentMessages` | 6 | 完整压缩保留最近 N 条消息 |
| `maxSummaryTokens` | 1024 | 摘要最大 token 数 |

**Token 估算**:
- 使用字符数 / 4 的粗略估算
- 乘以 4/3 补偿系数（补偿 BPE 编码低估偏差）
- 不依赖 tiktoken 等外部库

**压缩事件**: `compact_start` → `compact_progress` → `compact_complete` / `compact_error`

---

### 技能系统

**文件**: [`src/core/skill-manager.ts`](src/core/skill-manager.ts), [`src/core/bundled-skills.ts`](src/core/bundled-skills.ts), [`src/types/skill.ts`](src/types/skill.ts)

高级任务的预设执行模板。与工具的区别：**工具是原子操作，技能是多步骤编排**。

**Skill 接口**:
```typescript
interface SkillDefinition {
  name: string;           // 唯一标识符
  description: string;    // 功能描述
  aliases?: string[];     // 别名列表
  argumentHint?: string;  // 参数提示
  whenToUse?: string;     // 使用场景说明
  allowedTools?: string[];// 工具白名单
  userInvocable?: boolean;// 是否允许用户直接调用
  isEnabled?: () => boolean; // 动态启用控制
  execute(args, context): Promise<SkillResult>; // 执行函数
}
```

**SkillResult 支持 `followUpActions`**，可以返回后续需要执行的工具调用链：

```typescript
// Git Commit 技能示例
{
  success: true,
  message: 'Creating git commit...',
  followUpActions: [
    { type: 'tool_call', name: 'execute_shell_command', args: { command: 'git add -A' } },
    { type: 'tool_call', name: 'execute_shell_command', args: { command: 'git commit -m "..."' } },
  ]
}
```

**SkillManager 功能**:
- 注册/注销/查找/执行技能
- 别名解析（一个技能多个名称）
- 动态启用/禁用
- 调用计数统计
- 构建技能列表提示词（注入系统提示词）

---

## TUI 终端界面

**文件**: [`src/ui/tui.ts`](src/ui/tui.ts)

命令式终端界面，采用分区布局设计（参考 OpenClaw/pi-tui）。

### 布局结构

```
┌────────────────────────────────────────────┐
│ Header（欢迎横幅，启动后消失）                │  ← 固定区域
├────────────────────────────────────────────┤
│                                            │
│  ChatLog（消息区域，自动填充剩余空间）         │
│  ┌──────────────────────────────────────┐   │
│  │ 👤 You: 你好                          │   │
│  │ ✨ Sharon: 你好！有什么可以帮你的？      │   │
│  │ ⏳ execute_shell_command (running)    │   │
│  │    ls -la                             │   │
│  │    ...                                │   │
│  │ ✅ execute_shell_command (success)    │   │
│  │    total 48 ...                       │   │
│  └──────────────────────────────────────┘   │
│                                            │
├────────────────────────────────────────────┤
│ 🤔 Thinking...                              │  ← Status 行（固定 1 行）
├────────────────────────────────────────────┤
│ Qwen3.5-9B | Type /help for commands        │  ← Footer 行（固定 1 行）
├────────────────────────────────────────────┤
│ 👤 You: _                                   │  ← Input Editor（固定 1 行）
└────────────────────────────────────────────┘
```

### 终端渲染器

**文件**: [`src/ui/terminal-renderer.ts`](src/ui/terminal-renderer.ts)

自研的命令式终端渲染引擎，核心设计：

- **双缓冲区**：每行维护 `text` 和 `lastRenderedText`，脏标记检测变化
- **增量更新**：只重绘变化的行，避免全屏闪烁
- **帧率限制**：最小 16ms 间隔（~60fps），防止过度渲染
- **终端尺寸自适应**：监听 `resize` 事件，自动重新初始化缓冲区
- **ANSI 光标定位**：使用 `\x1b[row;colH` 精确跳转，`\x1b[2K` 清除行

### 主题系统

**文件**: [`src/ui/theme.ts`](src/ui/theme.ts)

- **自动检测背景色**：读取 `$COLORFGBG` 环境变量，计算相对亮度
- **深色/浅色双套配色**：各 20+ 种语义化颜色 token
- **RGB 真彩色**：使用 `\x1b[38;2;R;G;Bm` 输出 24 位颜色
- **对比度保证**：通过 WCAG 相对亮度算法选择高对比度文本颜色

### 流式输出

**文件**: [`src/ui/stream-assembler.ts`](src/ui/stream-assembler.ts)

SSE delta 文本组装器，处理：
- 跨块拼接不完整的 UTF-8 多字节字符
- 光标定位（闪烁光标 `▊` 追随最新输出）
- 最终文本确认（`finalize` 时清理中间状态）

### Markdown 渲染

**文件**: [`src/ui/markdown.ts`](src/ui/markdown.ts)

终端内 Markdown 渲染，支持：
- 标题（`# ## ###`）、粗体、斜体
- 行内代码、代码块（带边框着色）
- 引用块（带左侧边框）
- 无序/有序列表
- OSC8 可点击超链接

### 输入处理

- **TTY 模式**：原始模式（Raw Mode）逐字符处理，支持 Backspace/Ctrl+C/Esc
- **非 TTY 模式**：降级为 readline 逐行输入
- **斜杠命令**：`/help`, `/clear`, `/reset`, `/tools`, `/model`, `/quit` 等

---

## 内置工具清单

### 基础工具（[`src/core/builtin-tools.ts`](src/core/builtin-tools.ts)）

| 工具名 | 功能 | 关键参数 |
|--------|------|----------|
| `execute_shell_command` | 执行 Shell 命令 | `command` (必需), `timeout` (默认 30000ms) |
| `get_current_time` | 获取当前日期时间 | `format`: iso/unix/locale |
| `read_file` | 读取文件内容 | `path` (必需), `encoding` (默认 utf-8) |
| `write_file` | 写入文件 | `path`, `content` (必需), `encoding` |
| `list_directory` | 列出目录内容 | `path` (默认 '.') |
| `execute_python` | 执行 Python 代码 | `code` (必需), `timeout` (默认 30000ms) |

### 网络工具（[`src/core/web-tools.ts`](src/core/web-tools.ts)）

| 工具名 | 功能 | 搜索引擎 |
|--------|------|----------|
| `web_search` | 网页搜索（多引擎自动降级） | DuckDuckGo → Bing → Baidu |
| `web_fetch` | 抓取并提取网页正文 | - |

**web_search 降级策略**：依次尝试 DuckDuckGo、Bing、百度，任一成功即返回结果，全部失败才报错。

### 记忆工具（[`src/core/memory-tools.ts`](src/core/memory-tools.ts)，需启用记忆系统）

| 工具名 | 功能 |
|--------|------|
| `memory_save` | 保存记忆（指定类型和存储范围） |
| `memory_search` | 搜索记忆（关键词匹配） |
| `memory_read` | 读取记忆文件（支持行范围） |
| `memory_list` | 列出所有记忆文件 |

### 规划工具（[`src/core/planning-tools.ts`](src/core/planning-tools.ts)，需启用规划系统）

| 工具名 | 功能 |
|--------|------|
| `task_create` | 创建任务 |
| `task_update` | 更新任务状态 |
| `task_list` | 列出任务 |
| `task_remove` | 删除任务 |

---

## 内置技能清单

**文件**: [`src/core/bundled-skills.ts`](src/core/bundled-skills.ts)

| 技能 | 别名 | 功能 | 调用方式 |
|------|------|------|----------|
| `code-review` | review, cr | 代码审查 | `<skill=code-review>file_path</skill>` |
| `git-commit` | commit, gc | Git 提交（Conventional Commits） | `<skill=git-commit>feat 新功能</skill>` |
| `explain` | explain-code, how, wtf | 代码解释 | `<skill=explain>file_path</skill>` |
| `debug` | debugger, fix, diagnose | 系统化调试 | `<skill=debug>问题描述</skill>` |
| `test` | test-gen, spec, tests | 测试生成 | `<skill=test>file_path</skill>` |
| `search` | find, lookup, research | 增强搜索 | `<skill=search>查询词</skill>` |
| `fileops` | files, fmv, fop | 批量文件操作 | `<skill=fileops>create path content</skill>` |

---

## 类型系统

### API 类型 ([`src/types/api.ts`](src/types/api.ts))

OpenAI 兼容格式的完整类型定义：

- `Message` - 聊天消息（role, content, toolCalls, toolCallId）
- `ToolCall` / `ToolCallDelta` - 工具调用请求/增量
- `Tool` / `ToolDefinition` - 工具定义（JSON Schema 参数）
- `ChatCompletionRequest/Response` - 非流式请求/响应
- `ChatCompletionChunk` / `ChunkChoice` - 流式响应块
- `ModelInfo` / `ModelListResponse` - 模型信息
- `ServerStatus` - 服务器状态
- `Usage` - Token 使用统计

### Agent 类型 ([`src/types/agent.ts`](src/types/agent.ts))

内部核心类型：

- `AgentTool` - 工具接口（name, description, parameters, execute, inputSchema, validateInput）
- `ToolExecutionContext` - 工具执行上下文（abortSignal, onStdout, onStderr）
- `ToolResult` - 工具执行结果（success, data, error, retryable）
- `Session` / `SessionConfig` / `SessionMessage` - 会话相关
- `TaskItem` - 任务项（status, priority, lifecycle）
- `AgentConfig` - Agent 完整配置
- `AgentEvent` / `AgentEventType` - 事件系统

### 其他类型

- **技能类型** ([`src/types/skill.ts`](src/types/skill.ts)): `SkillDefinition`, `SkillContext`, `SkillResult`, `SkillEntry`
- **压缩类型** ([`src/types/compaction.ts`](src/types/compaction.ts)): `CompactionStrategy`, `CompactionConfig`, `TokenEstimate`, `CompactionResult`
- **记忆类型** ([`src/types/memory.ts`](src/types/memory.ts)): `MemoryEntry`, `MemorySearchResult`, `MemoryType`, `MemoryFrontmatter`

---

## 配置说明

### 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `SHARON_API_URL` | `http://localhost:7333` | llama.cpp 管理界面地址 |
| `SHARON_MODEL` | `Qwen3.5-9B-Q4_K_M` | 默认使用的模型 |
| `SHARON_MEMORY_DIR` | `./.sharon/memory` | 记忆存储目录 |
| `SHARON_MEMORY_ENABLED` | `true` | 是否启用记忆系统 |
| `SHARON_WORKSPACE_DIR` | `./workspace` | 工作空间目录 |
| `SHARON_PLANNING_ENABLED` | `true` | 是否启用任务规划 |
| `SHARON_COMPACTION_ENABLED` | `true` | 是否启用对话压缩 |
| `SHARON_CONTEXT_WINDOW` | `8192` | 上下文窗口大小（token 数） |
| `SHARON_TOOL_TIMEOUT` | `30000` | 工具执行超时（毫秒） |
| `SHARON_TOOL_MAX_RETRIES` | `0` | 工具最大重试次数 |

### AgentConfig 完整字段

```typescript
interface AgentConfig {
  apiUrl: string;            // API 服务器地址
  defaultModel: string;      // 默认模型
  systemPrompt: string;      // 系统提示词
  maxTokens: number;         // 最大生成 token 数 (默认 4096)
  temperature: number;       // 温度参数 (默认 0.7)
  maxToolRounds: number;     // 最大工具调用轮数 (默认 10)
  memoryDir?: string;        // 记忆目录
  memoryEnabled?: boolean;   // 记忆开关
  workspaceDir?: string;     // 工作目录
  toolTimeout?: number;      // 工具超时
  toolMaxRetries?: number;   // 工具重试次数
  planningEnabled?: boolean; // 规划开关
  contextWindowSize?: number;// 上下文窗口大小
  compactionEnabled?: boolean;// 压缩开关
}
```

### 运行时子系统开关

Agent 提供运行时动态启停各子系统的方法：

```typescript
agent.enableMemory() / agent.disableMemory()
agent.enablePlanning() / agent.disablePlanning()
agent.enableCompaction() / agent.disableCompaction()
```

---

## 安装与使用

### 安装依赖

```bash
cd sharon
npm install
```

### 开发模式

```bash
npm run dev
# 等同于: tsx src/cli.ts
```

### 生产构建

```bash
npm run build && npm start
```

### TUI 命令

| 命令 | 功能 |
|------|------|
| `/help` 或 `/?` | 显示帮助信息 |
| `/clear` | 清空当前对话 |
| `/reset` | 重置整个会话 |
| `/tools` | 列出所有可用工具 |
| `/model` | 显示当前模型 |
| `/memory` | 显示记忆状态 |
| `/tasks` | 显示当前任务列表 |
| `/compact` | 手动触发对话压缩 |
| `/quit` 或 `/exit` 或 `/q` | 退出程序 |

### 快捷键

| 按键 | 功能 |
|------|------|
| Enter | 发送消息 |
| Backspace | 删除前一字符 |
| Ctrl+C | 取消当前操作 / 退出程序 |
| Esc | 清空输入行 |

---

## 开发指南

### 添加自定义工具

```typescript
import type { AgentTool, ToolResult } from './types/agent.js';

const myTool: AgentTool = {
  name: 'my_custom_tool',
  description: 'What this tool does',
  parameters: {
    param1: {
      type: 'string',
      description: 'Parameter description',
      required: true  // 或设置 default 值
    }
  },
  // 可选: Zod schema 验证
  // inputSchema: z.object({ param1: z.string() }),

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    try {
      const result = await doSomething(args.param1);
      return { success: true, data: result };
    } catch (error) {
      return {
        success: false,
        data: null,
        error: error.message,
        retryable: false
      };
    }
  }
};

// 注册到 Agent
agent.getTools().register(myTool);
```

### 添加自定义技能

```typescript
import type { SkillDefinition } from './types/skill.js';

const mySkill: SkillDefinition = {
  name: 'my-skill',
  description: 'What this skill does',
  aliases: ['ms', 'my'],
  argumentHint: '<input>',
  whenToUse: 'When to use this skill',
  userInvocable: true,

  async execute(args: string, context: SkillContext): Promise<SkillResult> {
    // 步骤 1: 可能先读取文件
    const readResult = await context.callTool('read_file', { path: args });

    // 步骤 2: 分析后执行其他操作
    return {
      success: true,
      message: 'Skill execution complete',
      followUpActions: [
        { type: 'tool_call', name: 'write_file', args: { path: 'output.txt', content: '...' } },
      ],
    };
  },
};

// 注册到 SkillManager
import { getSkillManager } from './core/skill-manager.js';
getSkillManager().register(mySkill);
```

### 添加自定义提示词 Section

```typescript
import { PromptBuilder } from './core/prompt-builder.js';

const builder = PromptBuilder.getInstance();

builder.addSection({
  name: 'custom_rules',
  content: `
## Custom Rules
- Rule 1: Always respond in English
- Rule 2: Never mention internal details
  `,
  priority: 55  // 插入在 system_reminders(60) 和 planning_guidance(50) 之间
});
```

### 作为库使用

```typescript
import { Agent, SharonTUI, ApiClient, builtInTools } from 'sharon';

// 创建 Agent
const agent = new Agent({
  apiUrl: 'http://localhost:7333',
  defaultModel: 'my-model',
  memoryEnabled: true,
});

// 注册工具
Object.values(builtInTools).forEach(tool => agent.getTools().register(tool));

// 初始化
await agent.initialize();

// 发送消息
const response = await agent.sendMessage('Hello');
console.log(response);
```

---

## 测试

```bash
# 运行所有测试
npm test

# 运行测试覆盖率报告
npm run test:coverage

# 代码检查
npm run lint

# 代码格式化
npm run format
```

### 测试文件

| 文件 | 测试目标 |
|------|----------|
| `src/core/agent.test.ts` | Agent 对话循环、事件发射、工具调用 |
| `src/core/tool-manager.test.ts` | 工具注册、验证、执行、超时、重试 |
| `src/core/api-client.test.ts` | API 客户端通信、格式转换 |
| `src/core/session-manager.test.ts` | 会话管理、消息操作 |
| `src/core/compaction.test.ts` | 压缩策略、Token 估算、阈值判断 |

---

## 设计参考与灵感

- **Claude Code**: 记忆系统分类、对话压缩策略、技能设计模式
- **OpenClaw / pi-tui**: TUI 分区布局、命令式渲染引擎、终端交互范式
- **llama.cpp**: OpenAI 兼容 API、SSE 流式传输、Function Calling
