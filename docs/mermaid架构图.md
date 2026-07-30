# Mermaid 架构图

> 三张图把 Sharon 系统的整体结构讲清楚：先看分层（图 1），再看状态机怎么转（图 2），最后看一次任务跑下来发生了什么（图 3）。

---

## 图 1：系统分层架构

**这张图想说明什么**：Sharon 一共分 7 层，每一层只管自己那一摊事，不越界。数据流是自上而下的，事件流是横着走的（用虚线表示）。

```mermaid
flowchart TB
    subgraph EXT["外部世界"]
        USER(["👤 用户 / Developer"])
        LLM_BACKEND[("🦙 llama.cpp / Ollama<br/>OpenAI 兼容 API")]
    end

    subgraph L1["① 启动层 Entry"]
        CLI["cli.ts<br/>启动入口"]
        LIB["index.ts<br/>公共 API 导出"]
    end

    subgraph L2["② 编排层 Orchestration"]
        WE["WorkflowEngine<br/>— stateStack 状态栈<br/>— lastSystemState 跨任务状态<br/>— lastFinalOutput 上一轮结果<br/>— ModuleRegistry 模块注册表"]
    end

    subgraph L3["③ 执行层 Execution"]
        EFSM["EFSMDriver<br/>状态机驱动器"]
        AIL["anchorInnerLoop<br/>单锚点内部循环（4 步）"]
        TAF["transitionAction<br/>锚点间转移工厂"]
    end

    subgraph L4["④ 能力层 Capability（所有模块都按 SharonModule 契约注册）"]
        LLM["LlmModule<br/>调大模型"]
        CB["ContextBuilderModule<br/>拼 prompt"]
        ENT["EntityModule<br/>实体管理"]
        WS["WorkspaceSyncModule<br/>工作目录同步"]
        ANA["AnchorAnalyzerModule<br/>锚点分析"]
        APL["AnchorPlannerModule<br/>锚点规划"]
        TOOL["ToolRegistrarModule<br/>工具注册与执行"]
        VER["VerifierModule<br/>状态验证"]
        SNAP["SnapshotModule<br/>快照管理"]
        STANCE["StanceModule<br/>系统立场管理"]
    end

    subgraph L5["⑤ 核心算法层 Core Algorithm"]
        AP["AnchorPlanner<br/>规划 1a→1b 总路径"]
        ARP["AnchorRoutePlanner<br/>找中间锚点 2a"]
        AN["AnchorAnalyzer<br/>分析实体"]
        RP["RoutePlanner<br/>DFS in-order"]
        VT["Verifier<br/>三层验证"]
        ST["StanceTransformer<br/>系统立场转换"]
        ISC["ImportanceScorer<br/>实体重要性打分"]
    end

    subgraph L6["⑥ 存储层 Storage"]
        EPR["EntityRepository<br/>内存实体仓库"]
        FSE["FSEntityRepository<br/>工作目录落盘"]
        MEM["MemoryManager<br/>长期记忆"]
        SS["SnapshotStore<br/>状态快照"]
    end

    subgraph L7["⑦ 表现层 Presentation"]
        TUI["TUI 终端界面"]
        DASH["Dashboard :7890<br/>Web + SSE 实时推送"]
    end

    BUS[/"📡 AgentEvent 事件总线<br/>(状态/日志/检查点/验证)"/]

    USER -- "自然语言 / 任务" --> CLI
    CLI --> WE
    LIB -.-> WE
    WE -- "任务链" --> EFSM
    EFSM -- "单锚点" --> AIL
    EFSM -- "状态转移" --> TAF
    AIL -- "ctx.resolve(cap)" --> CB
    AIL -- "ctx.resolve(cap)" --> LLM
    AIL -- "ctx.resolve(cap)" --> STANCE
    AIL -- "ctx.resolve(cap)" --> TOOL
    TAF -- "ctx.resolve(cap)" --> VER
    TAF -- "ctx.resolve(cap)" --> SNAP
    WE -- "ctx.resolve(cap)" --> APL
    APL --> AP
    APL --> ARP
    AP --> RP
    ARP --> ISC
    AP --> AN
    AN --> EPR
    RP --> FSE
    LLM -- "HTTP 请求" --> LLM_BACKEND
    EPR <--> FSE
    EPR <--> MEM
    SNAP --> SS
    WE -- "emit()" --> BUS
    BUS -- "订阅" --> TUI
    BUS -- "SSE 推送" --> DASH

    classDef ext fill:#fff5e6,stroke:#d97706,color:#92400e
    classDef l1 fill:#fef3c7,stroke:#f59e0b
    classDef l2 fill:#dbeafe,stroke:#2563eb,color:#1e3a8a
    classDef l3 fill:#e0e7ff,stroke:#4f46e5,color:#312e81
    classDef l4 fill:#dcfce7,stroke:#16a34a
    classDef l5 fill:#fce7f3,stroke:#db2777,color:#831843
    classDef l6 fill:#f3e8ff,stroke:#9333ea,color:#581c87
    classDef l7 fill:#fee2e2,stroke:#dc2626,color:#7f1d1d
    classDef bus fill:#f1f5f9,stroke:#475569,stroke-dasharray: 5 5

    class USER,LLM_BACKEND ext
    class CLI,LIB l1
    class WE l2
    class EFSM,AIL,TAF l3
    class LLM,CB,ENT,WS,ANA,APL,TOOL,VER,SNAP,STANCE l4
    class AP,ARP,AN,RP,VT,ST,ISC l5
    class EPR,FSE,MEM,SS l6
    class TUI,DASH l7
    class BUS bus
```

**直白解释**：

- **启动层**：用户敲一行 `npx tsx src/cli.ts` 就走 cli.ts 进系统。
- **编排层**：WorkflowEngine 是总指挥，脑子里记着三件事 —— 状态栈（出错能回退）、上一轮系统状态（跨任务衔接）、上一轮最终输出（理念 1）。它手里还有一份 ModuleRegistry 模块注册表。
- **执行层**：EFSMDriver 负责"现在走到哪个锚点了"；anchorInnerLoop 负责"在当前这个锚点里干活"；transitionAction 负责"从 A 锚点走到 B 锚点时该调用哪个模块"。
- **能力层**：10 个模块都是干活的（调 LLM、拼 prompt、跑工具、做验证……），但**它们互不认识**，都只通过 `ctx.resolve("模块名")` 拿别人。
- **核心算法层**：纯函数式的算法，Planner 算路径、Analyzer 算实体、Verifier 三层验证、ImportanceScorer 算分数。
- **存储层**：实体进内存仓库、关键中间数据落工作目录、长期记忆存 .sharon/memory、状态快照存 .sharon/snapshots。
- **表现层**：终端 TUI 和 Web Dashboard 都只是事件的"观众"，谁也不改系统状态。
- **事件总线**：所有模块通过 emit 往总线上发事件，表现层订阅总线就能实时看到系统在干啥。
- **关键设计**：**箭头都是从上往下的**，没有反向依赖。这就是为什么模块都能插拔。

---

## 图 2：EFSM 状态机流转

**这张图想说明什么**：用户发一次任务，系统里锚点是怎么一个一个走完的。圆角矩形是"停下来检查的状态"，棱形是"做什么决定"，虚线是"路径内部的步骤"。

```mermaid
stateDiagram-v2
    direction TB

    [*] --> S0: 接收用户输入

    S0: S0 · 预规划<br/>收集上一轮 lastSystemState

    state "规划阶段（递归二分 maxDepth=2）" as PLAN {
        direction LR
        S1a: ● 1a · 起始锚点<br/>entryState = current
        S1b: ● 1b · 目标锚点<br/>LLM 预测的最终状态

        S2a: ● 2a · 中间锚点<br/>路线规划器找出来的

        S3a: ● 3a · 中间锚点
        S3b: ● 3b · 中间锚点

        S1a --> S2a: Transition 1a→2a
        S2a --> S1b: Transition 2a→1b

        S1a --> S3a: 递归规划 1a→2a
        S2a --> S3b: 递归规划 2a→1b
    }

    state "执行阶段" as EXEC {
        direction TB
        E1: ▷ anchorInnerLoop<br/>4 步: capture → build&call → tools → emit&stance
        V1: ✓ Verifier<br/>三层检查<br/>(intermediate → preStance → output)
        E2: ⇠ 失败回退<br/>从 snapshotStack 恢复
        E3: ↻ 备用路径<br/>onFailureReplan

        E1 --> V1: 输出
        V1 --> E2: 不通过
        E2 --> E3
        E3 --> PLAN: 重新规划
        V1 --> [*]: 通过 → 下一锚点
    }

    S0 --> S1a: captureStartState
    PLAN --> E1: driveEFSM
    E1 --> S1b: 所有锚点都完成
    S1b --> SF: final_output 落盘

    SF: SF · 最终立场<br/>系统立场转换 + 输出给用户
    SF --> [*]: 任务结束

    note right of V1
      验证器三层检查:
      1. intermediate 实体
      2. preStanceOutput
      3. output 实体
      任意一层命中就算通过
    end note

    note left of E2
      状态回退 = 把快照栈顶
      的 SystemState 整体恢复
      (实体 + workspace + 立场 + 用户)
    end note
```

**直白解释**：

- **S0 预规划**：先把上一轮的 `lastSystemState` 拿出来，准备给这次任务用。
- **规划阶段（PLAN）**：
  - `1a` 是起始锚点，记录"现在系统长啥样"。
  - `1b` 是目标锚点，**让 LLM 预测任务完成后系统应该长啥样**。
  - 然后 Planner 从两端向中间递归二分，每段路径最多加一个中间锚点（`2a`、`3a`、`3b`）。
  - 限制 `maxDepth=2`，最深就 3 层锚点。
- **执行阶段（EXEC）**：在每两个相邻锚点之间跑 `anchorInnerLoop`，4 步走完（捕获输入 → 拼 prompt 并调 API → 执行工具 → 输出并转立场）。
- **V1 验证**：每跑完一对锚点，Verifier 跑三层检查，看当前真实状态是不是符合目标锚点的要求。**任一层命中就算通过**（小模型不严格按要求返回时也能放过）。
- **E2 回退**：验证不过就从快照栈顶恢复状态，回到上一个稳定锚点。
- **E3 备用路径**：再让 Planner 重新规划一条路。
- **SF 最终立场**：所有锚点都过，把 final_output 落盘，转系统立场，把结果丢给用户。
- **关键不变量**：
  1. **锚点不干活**，只记状态。LLM 调用和工具执行只发生在 Transition 内部。
  2. **回退是闭包**：`push` 和 `pop` 严格 LIFO，状态恢复不会乱。
  3. **跨任务衔接**：上一任务的 `lastSystemState` 自动注入下一任务的 `1a`，不用人工传。

---

## 图 3：单次任务时序

**这张图想说明什么**：从用户敲下任务，到拿到结果，整个流程谁先谁后。**特别标注了 LLM 在哪些点被调** —— 整个系统里只有 4 个地方会调 LLM。

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant CLI as cli.ts
    participant WE as WorkflowEngine
    participant EFSM as EFSMDriver
    participant AP as AnchorPlanner
    participant AIL as anchorInnerLoop
    participant CB as ContextBuilder
    participant LLM as LlmModule
    participant V as Verifier
    participant SNAP as SnapshotModule
    participant T as ToolRegistrar
    participant DASH as Dashboard

    U->>CLI: "下载平底鞋图片并保存"
    CLI->>WE: run(task)
    WE->>WE: 注入 lastSystemState
    WE->>EFSM: drive(taskChain)

    rect rgb(245, 245, 255)
    note over EFSM,AP: 【LLM 调用点 1】路径规划
    EFSM->>AP: plan(1a, 1b)
    AP->>LLM: predictGoalState(task)
    LLM-->>AP: goalEntities
    AP->>AP: RoutePlanner.plan() + AnchorRoutePlanner.findMid()
    AP-->>EFSM: 路径树 [1a→2a→1b] + 子路径
    end

    loop 每个锚点对 (A→B)
        rect rgb(240, 255, 245)
        note over AIL,SNAP: 路径内 4 步
        AIL->>SNAP: push(SystemState)
        AIL->>CB: buildContext(transitionCtx, A, B)
        CB->>LLM: stream() ← 调用点 2
        LLM-->>CB: tool_calls / response
        CB-->>AIL: prompt + toolSpec

        AIL->>T: execute(tools) ← 调用点 3
        T-->>AIL: tool_results
        AIL->>CB: emit + stance
        end

        rect rgb(255, 248, 240)
        note over AIL,V: 【LLM 调用点 4】验证
        AIL->>V: verify(B.requiredState, actualState)
        alt 验证通过
            V-->>AIL: ok → 进入下一锚点
            AIL->>DASH: emit("anchor_complete")
        else 验证失败
            V-->>AIL: failure(reason)
            AIL->>SNAP: pop() + restore
            AIL->>AP: onFailureReplan()
            AP-->>EFSM: 备用路径
        end
        end
    end

    EFSM-->>WE: final_output + lastSystemState
    WE->>DASH: emit("task_complete")
    WE-->>CLI: result
    CLI-->>U: 终端输出 + 流式渲染
```

**直白解释**：

- **第 1~5 行**：用户敲任务 → CLI 接住 → 交给 WorkflowEngine → 把上一轮的状态装进来 → 启动 EFSMDriver。
- **紫色块（调用点 1）**：规划阶段。Planner 让 LLM 预测"任务完成后系统长啥样"，拿到目标实体后规划完整路径树。
- **绿色块（调用点 2 + 3）**：执行阶段，每两个相邻锚点之间都做 4 步：
  1. `SNAP.push` 存当前状态快照
  2. `ContextBuilder` 拼 prompt → **调 LLM**（点 2）
  3. 拿到 LLM 输出后，**调工具**（点 3）
  4. 输出 + 转系统立场
- **橙色块（调用点 4）**：验证阶段。Verifier 跑三层检查，过就推进下一锚点并发 Dashboard 事件；不过就 `SNAP.pop` 恢复状态，让 Planner 重规划。
- **最后 4 行**：所有锚点都过完，把 final_output 和新系统状态回给引擎，引擎发"任务完成"事件给 Dashboard，最终结果通过 CLI 渲染给用户。
- **LLM 调用次数公式**：每次任务 LLM 调用次数 = **1（规划）+ N（每个锚点对一次）+ 0~1（验证可选）**。N 通常 1~3，因为 `maxDepth=2` 限制路径最多 5 段。
- **对比 ReAct**：传统 ReAct 是 LLM 自由循环，调多少次完全不可控；Sharon 把它压成了**确定性的 1+N+0~1 次**。这就是"小模型也能跑长工具链"的关键。

---

## 一句话总结

- **图 1** 回答"系统分几层、谁干啥"。
- **图 2** 回答"一次任务锚点怎么走、错了怎么回退"。
- **图 3** 回答"具体谁先调谁、LLM 出现在哪几个步骤"。

三张图加一起，就够把 Sharon 的核心设计讲清楚。
