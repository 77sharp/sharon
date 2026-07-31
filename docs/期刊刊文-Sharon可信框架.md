# 基于状态锚点和数据实体的闭环式本地模型可信应用框架

**作者**：作者1，作者2

（1. ××大学 ××学院，××省 ××市 ××××××；2. ××研究院，××省 ××市 ××××××）

**摘  要**：本研究以利用本地小模型进行可信化长流程AI工程应用为研究目的，区别于ReAct、LangGraph等模型应用框架，提出了基于状态锚点和数据实体的闭环式本地模型可信应用框架Sharon。该框架一方面，把系统的任务（包括工具调用任务和自然语言对话任务）转化为从起始锚点、到中间锚点、再到结果锚点（又成为下一个任务的起始锚点）的持续状态流转；另一方面，将关键任务数据作为实体对象进行磁盘存储，作为描述系统状态、任务执行、锚点验证的重要依据。该框架通过锚点和实体的联结设计、上下文聚焦当前锚点间状态转移、工具调用的选择题式设计，以此努力降低对本地小模型推理精度的依赖、提高长工具链条调用的稳定性，亦使系统变得显式状态可观测、可验证、可回退。对于面向涉密封闭信息系统和移动终端的智能体建设有创新的理论意义，同样对llm工程应用框架的研究有参考价值。

**关键词**：状态锚点；数据实体；可信框架；本地小模型；工具调用

**Abstract**: This study aims at trustworthy long-flow AI engineering applications on local small language models. Differing from existing model application frameworks such as ReAct and LangGraph, it proposes Sharon, a closed-loop trustworthy local-model application framework based on state anchors and data entities. On one hand, the framework transforms system tasks (including tool-invocation tasks and natural-language dialogue tasks) into a continuous state flow from a start anchor, through intermediate anchors, to a result anchor (which becomes the start anchor of the next task). On the other hand, key task data is stored on disk as entity objects, serving as an important basis for describing system state, task execution, and anchor verification. Through the coupled design of anchors and entities, context focusing on state transitions between the current and the next anchor, and a multiple-choice style design for tool invocation, the framework strives to reduce the dependence on the inference accuracy of local small models and improve the stability of long tool-chain invocation, while making every step explicitly state-observable, state-verifiable and rollback-capable. The framework provides innovative theoretical significance for building agents in classified closed information systems and mobile terminals, and offers reference value for the research of LLM engineering application frameworks.

**Keywords**: state anchor; data entity; trustworthy framework; local small language model; tool invocation

## 0 引言

随着大语言模型（LLM）能力的快速提升，端侧本地模型应用框架正成为人工智能落地的关键方向之一[1][2]。一方面，Apple Intelligence、Qualcomm、HarmonyOS 等厂商相继推出面向移动终端的端侧大模型应用框架[3]，希望把 AI 助手、日常对话、文档处理等能力下沉到本地，以保护用户的本地隐私；另一方面，企业涉密信息系统、工业控制、关键基础设施等领域的数据"不出域"诉求日益突出，亟需在封闭信息系统内构建可信的模型应用框架[4]。两类场景共同形成了"数据不出域、模型可下沉、任务需可信"的强烈模型应用框架需求。

目前业界已有多种 LLM 应用框架，比如：**ReAct 系**[1]以"推理-行动"自由循环驱动任务执行，结构灵活但缺乏外部状态管理；其衍生工作 Reflexion[5]、Self-Refine[6]、CRITIC[7]引入语言化反思与自我修正，但仍属开环循环，依赖模型自评能力。**状态图系**以 LangGraph[9]为代表，将任务组织为显式的有向状态图，降低了对自由推理的依赖。**流程编排系**以 LangChain、Coze（扣子）为代表，通过节点拖拽式编排组装提示词、工具与检索组件，降低开发门槛，自由度高但易失控。**多智能体系**（Multi-Agent）[10][11]聚焦 agent 间协作，试图通过任务分工提升任务的处理能力。
然而，当模型下沉至本地、规模压缩到 9B/12B 量级后，小模型在这些通用的大预言模型架构中展现出固有缺陷：上下文窗口压力大、工具调用格式生成错误、工具调用逻辑错误，且在多步推理中易出现幻觉与漂移[3]。
上述的框架均未针对小模型的这些缺陷进行专门适配，具体表现在四个方面：
一是以开环循环为主，LLM 调用次数与推理路径不可控，进一步加剧上下文窗口与推理精度压力；
二是上下文管理粗放，历史信息无差别累积于上下文窗口，缺乏针对当前任务步骤的上下文聚焦机制，小模型的有限窗口被无关信息挤占；
三是在流程中缺乏显式状态管理与受控回退能力，任务执行过程中的中间状态不可观测、不可追溯，失败后只能依赖模型重新生成，无法恢复到上一个稳定状态；
四是工具调用强依赖模型自身的格式生成与参数推理能力，未从框架层面提供结构化的工具匹配与调用保障机制。
在实际验证当中，使用8G显存显卡对Qwen3.5、Gemma4等的量化模型进行推理，实际任务仅能维持约六七轮工具调用，后续的工具调用会因为模型能力问题而失败，导致任务执行失败。

现亦有人专门针对语言小模型工具调用进行架构设计，其代表性工作大致可归纳为五类。**任务解耦路线**以 AgentFlux[13] 为代表，将一次工具调用拆为"工具选择"与"参数生成"两步，分别由专门的 LoRA Adapter 承担，以降低小模型在单一决策面上的认知负荷。**专用模型微调路线**以 Google FunctionGemma[14]、Microsoft Fara-7B[15] 为代表，针对函数调用或 PC 操控任务在 270M–7B 量级小模型上进行专项微调或端到端强化学习，使小模型在结构化工具调用上获得比通用小模型更稳定的输出。**引导解码与 Schema 约束路线**以 vLLM / SGLang / TensorRT-LLM 配合 XGrammar / Outlines[16] 等服务栈为代表，通过 JSON Schema、CFG、正则等机制在解码阶段强制小模型输出合法工具调用格式，从"生成正确格式"层面降低失败率。**大小模型协同的混合架构**以 Sharma 等《Small Language Models for Agentic Systems》[17] 与 NVIDIA 关于 SLM 代理未来的论述为代表，核心思路是让小模型承担日常工具调用、仅在不确定或复杂推理时升级到大模型兜底，以大小模型分工代替单一小模型的闭环可信。**任务分型与模板化路线**以 a21.ai 提出的"Tier-based Reasoning"三层任务分类[18]、berget.ai 提出的"Feature Routing"按功能预分配[19]、Paul Bryant 提出的"Skill Taxonomy 与 Data Contract"[20]、以及"Prompt Template Agent / 模板增强型单体智能体"[21]等为代表，其共同思路是先由开发者**预先枚举并标注任务类型**（如意图分类、实体抽取、工具调用、对话生成等若干"技能簇"或"层级"），再为每类任务**预设专属的处理范式**——专属小模型、专属 LoRA Adapter、专属 prompt 模板或专属 JSON Schema 路由。该路线在可控场景中能显著提升特定类型的输出稳定性，但**强依赖开发者对任务空间的事先枚举**，且**跨类型任务的衔接需手工拼接**——一旦出现未在预设清单内的任务类型或跨类型组合，模型便会落到默认通用路径，可信保障随之退化。

然而，上述工作呈现出共性局限：**以"让小模型更准"为主要应对手段**——或拆分任务、或专项微调、或解码约束、或大模型兜底、或边云协同、或任务分型与模板化——**均未从框架层为小模型提供"显式状态可观测—语义级可验证—受控可回退"三位一体的闭环可信机制**。换言之，现有工作承认小模型"会出错"，其应对方式集中在"输出侧"或"模型侧"减少错误，而非在"任务流程侧"为错误本身建立可恢复的工程通路。当 9B/12B 量级小模型在消费级显卡上独立承担长流程应用、且不允许大模型兜底时，仅靠"让模型更准"难以在第六、七轮工具调用之后仍保持稳定执行；架构层面的可信闭环能力由此成为不可绕过的工程问题。

针对上述不足，本文提出基于状态锚点与数据实体的闭环式本地模型可信应用框架 Sharon，把开环循环改造为闭环可验证的有状态流转，在尽量减小语言小模型依赖的同时，使每一步都有显式状态、可验证、可回退。本文的主要贡献如下：

1. **提出一个新颖的面向本地小模型的应用架构方案**：创新式地提出基于状态锚点和数据实体的设计方案；

2. **基于状态锚点，实现系统闭环状态演化或者回退**：以闭环系统为环境主体、任务执行即系统环境状态变化的本体论视角，将工作目录作为封闭执行环境、数据实体作为状态具象载体，为可信审计与受控回退提供本体基础；

3. **基于状态锚点，实现自然语言任务和工具调用任务的统一**：两种任务之间的差异不再体现为预定范式之间的差异，而是不同任务复杂度之间差异。

4. **基于状态锚点，实现将执行时llm推理强度由长任务变为两个相邻锚点间**：每次 LLM 调用只承担两个相邻锚点间的一次状态转移推理，上下文也仅聚焦当前锚点间所需实体而非全任务历史，大幅降低对小模型长程推理能力的依赖。

5. **基于数据实体，实现锚点显式验证与受控回退的可信能力**：通过数据实体落盘存储，把抽象的系统状态变化具象化为数据实体对象的增加、减少与内容变化，使每一次锚点进入判定都能基于数据实体的差异做客观语义判定，同时为回退提供精确的状态边界。

6. **基于数据实体，创新式地提供一种将长任务进行递归细分的方法**：基于数据实体变化作为切分依据，寻找实体变化最显著的中间锚点（新增/减少/内容变化三方面），通过可终止的递归二分递归确认最终路径。

7. **实现面向本地小模型的工程适配能力**：通过结构化工具匹配、LLM 调用次数可控、跨任务状态自动衔接等架构设计，使 9B/12B 量级本地模型可承担长流程应用任务，从架构层面保障"模型可下沉"的工程可行性。

## 1 Sharon框架设计

Sharon 框架是一个基于状态锚点和数据实体的可信安全架构，区别于传统的 ReAct 任务链架构，主要适用于闭环系统。本节从框架总览、闭环系统与数据实体、锚点与转移的职责划分、任务统一模型、锚点规划、锚点内执行、状态验证与受控回退、工具能力与节点规范等方面，完整阐述整个应用框架的设计。

### 1.1 框架总览：任务流程即情景状态锚点的流转

Sharon 框架将工作系统任务（包括工具调用任务和自然语言对话任务）的整体流程，转化为系统情景状态锚点从起始锚点、到中间锚点、再到结果锚点之间的状态流转。系统对于一次任务的结果情景状态锚点，自动成为下一个任务的开始情景状态锚点，以此保证整个工作系统的任务状态持续安全流转。

情景锚点的涵义：把闭环的系统作为环境的主体，任务的执行其实这个系统跟随任务的执行而发生的环境状态的变化，这就是由一个情景变化为另一个情景。设立情景锚点就是为了记录重要的系统情景状态。任务的执行为系统从一个状态变为另一个状态，即情景锚点流转为下一个情景锚点。设立数据实体的意义就是为了记录不同系统状态中有什么以及互相的区别。

具体而言，一次任务的执行呈现为锚点链「1a → 2a → 1b」（其中 1a 为起始锚点、2a 为中间锚点、1b 为结果锚点）；而该任务的结果锚点 1b 通过编排层持有的 lastSystemState 自动注入下一任务的起始锚点 1a（需要进行特殊的预处理，尽量只保留下一任务需要的实体），从而形成跨任务的持续流转链：

> 任务 1：1a → 2a → 1b  ══ *lastSystemState 自动注入* ══▶  任务 2：1a → 2a → 1b  ══▶  ⋯（后续任务）

由此无需人工传递上下文，保证整个工作系统的任务状态持续安全流转。

由于锚点主要负责状态的记录，并不负责任务的执行，执行工作就交给执行路径线段（两个相邻锚点的连线）去做。执行路径线段在一开始被规划出来时就负责记录如何从一头的状态锚点执行到另一头的工作锚定的状态。这一原则带来三个直接收益：一是每一步都有显式状态可观测，二是每一步都可验证，三是每一步都可回退。

### 1.2 闭环系统

因为需要通过锚点去衡量系统的状态，所以这个系统的状态必须是可控的。在闭环或者尽量闭环的系统中，这一点更好实现。

对于实际的项目实现来讲，也许workspace 目录就是这个封闭的工作系统，它的整体被sharon框架严格控制。

### 1.3 数据实体

框架将工作系统里的工作数据作为实体对象，包括对任务过程中的关键中间数据进行磁盘文件系统存储，作为划分任务中间锚点的关键依据，同样也是进行锚点验证的重要依据。

在当前的框架设计中，将状态锚点描述为数据实体的集合。

由于数据实体均落盘存储，因此锚点态变化都表现为文件内容变化，可归为三方面：增加的实体、减少的实体、内容发生变化的实体。

一个数据实体的结构有如下定义：
```typescript
// 数据实体（项目实际定义，src/core/anchor/types.ts）
interface DataEntity {
  id: string;                       // 全局唯一 ID
  type: DataEntityType;             // 实体类型（见下表）
  content: unknown;                 // 实体内容，根据 type 解释
  provenance: {                     // 来源信息
    anchorId: string;               //   产生该实体的锚点 ID
    tool?: string;                  //   来源工具名（若有）
    llm?: boolean;                  //   是否由 LLM 生成（若是）
  };
  verified: boolean;                // 是否通过验证
  dependencies: string[];           // 依赖的其他实体 ID
  createdAt: number;                // 创建时间戳
  updatedAt?: number;               // 最后更新时间戳
  summary: string;                  // 人类可读摘要
  importance?: number;              // 重要性评分 0-1
  tags?: string[];                  // 标签（用于索引/查询）
  stale?: boolean;                  // 是否已过时（被取代但保留供审计）
}
```

按 `type` 字段，实体可分为以下几类：

| 实体类型 | 含义 | 典型 content | 受保护 |
|---|---|---|---|
| `user_input` | 用户的原始输入 | 自然语言文本 | ✓（永不清理） |
| `user_entity` | 用户实体（人格化抽象） | 累积的用户状态、需求、意图 | — |
| `user_profile` | 用户档案 | 长期偏好与画像 | ✓（永不清理） |
| `system_stance` | 系统实体（人格化抽象） | 系统立场、主体信息、环境元信息 | ✓（永不清理） |
| `file` / `folder` / `document` | 工作目录中的实体文件 | 文件路径或内容片段 | — |
| `tool_result` | 工具调用结果 | 工具返回的原始数据 | — |
| `intermediate_data` | 任务中间数据 | 中间计算结果 | — |
| `draft_output` | 草稿输出 | 候选回答文本 | — |
| `final_output` | 最终输出 | 经审查后的回答文本 | — |

其中 `id` 保证全局可追溯，`provenance` 记录"谁在哪个锚点、由谁产生"以支持审计，`dependencies` 描述实体间的派生关系（用于实体清理时检查"被依赖则不清理"），`importance` 供 2.1 节的实体管理器打分与归档使用，`stale` 标记被取代的旧实体（保留供审计但不再参与上下文组装）。后续小节中凡提及"实体"均指此结构。

框架持续维护两类基本数据实体：
一是用户实体：作为独立持久化实体存在，用户语言文本的输入注入其中，作为该实体实时状态和要求的一部分；在比较当前锚点与目标锚点之间的状态时，用户实体前后的状态差异是重要的比较点，自然语言任务的成功对话就是参照用户实体的前后状态差异进行判断的。
二是系统实体：包括维护系统的立场、系统的主体信息，还应包含环境的元信息和当前时间等，使得到的回答具备系统实体的立场。

这两类实体在系统内部均有实际的磁盘存储，是单独的文件。正是因为这两个基本实体的存在，自然语言任务与工具调用任务的统一便成为了可能。

### 1.4 自然语言任务与工具调用任务如何实现统一

实际项目中用户实体的定义：用户实体（type 为 `user_entity`）是一个独立持久化的 DataEntity，其 `content` 字段结构如下：

```typescript
// 用户实体 content
{
  profile: {};          // 用户档案（长期偏好、角色等）
  lastInput: '';        // 最近一次输入
  inputHistory: [];     // 输入历史（按时间累积）
  currentIntent: '';    // 当前意图（由 LLM 在对话中持续更新）
}
```

用户实体的关键设计是"人格化抽象"：与 `user_input`（一次性输入）不同，`user_entity` 在整个工作系统中持续存在，跨任务、跨锚点、跨会话流转（被 `PROTECTED_TYPES` 保护永不清理），其 `currentIntent` 字段会随对话推进而变化——这正是 1.3 节"前后锚点的用户实体状态差异"的具体载体。比较当前锚点与目标锚点之间的用户实体差异，是判断自然语言任务成功与否的关键依据。

实际项目中系统实体的定义：系统实体（type 为 `system_stance`）同样是一个独立持久化的 DataEntity，其 `content` 字段结构如下：

```typescript
// 系统实体 content
{
  tone: 'friendly',                              // 用户指定的语气
  identity: 'You are Sharon, a local AI...',     // 身份声明（赋予一定的人格倾向）
  currentTime: '',                 // 当前时间
  timezone: 'Asia/Shanghai',                     // 时区（Intl.DateTimeFormat 自动获取）
  environment: {...},                            // 环境元信息（Node 版本、OS、内存等）
  suggestedTone: '...',                          // 根据时段推荐的友好语气
  toneAutoInferred: true,                        // tone 是否由系统自动推断
}
```

系统实体的关键设计也是"人格化抽象"：与一次性 prompt 不同，`system_stance` 在整个工作系统中持续存在并随锚点流转（同样被 `PROTECTED_TYPES` 保护）使系统始终以"此时此地此项目的 Sharon"身份回答，而不受任务推进的影响。

因为这两种实体的设计，自然语言任务能够通过改变基本实体的内容，从而发生系统状态的改变。具体而言，自然语言任务虽然没有产生新的"业务数据实体"，锚点的内容会发生变化，前者反映"用户想做什么"、后者反映"系统在何时何地说什么"，这两个基本实体差异（主要是用户实体的差异），构成了自然语言任务的状态变化证据。这一机制使自然语言对话与工具调用任务不再以"是否调用工具"为分类边界，而是统一以"实体差异"为分类边界，体现为不同任务复杂度之间的差异。

另外，因为数据实体对象的存在，用户实体与系统实体的前后状态差异同样能够进行显式地验证。

比如，在一次实际的测试中，出现了以下内容，没有还没有对系统实体身份进行限定：
“── You ──────────────────────────────────────────────────────────────────────────
 你好                                                                        
🤔  Thinking...                                                                         
 ○ 收到用户任务 · 开始
 。。。
 Mulin，晚上好呀～🌙 这么晚还醒着，是在思考什么有趣的事情，还是有什么心事想和我聊聊
 。。。
 ── You ──────────────────────────────────────────────────────────────────────────
 我想和你一起喝茶可以么
 。。。
 好的，Mulin，我已经准备好继续陪伴你了。有什么想聊的，或者需要我帮忙的，随时告诉我 
 。。。   
 ✗ 状态验证失败 → 回退 + 备用路径
 。。。
Mulin，这么晚还醒着呀～🌙 是有什么特别的事情在脑海里转悠，还是单纯想和我待一会儿呢？
我刚刚泡了一壶淡淡的茉莉花茶，茶香正飘着呢。要不要也来一杯？我们就像这样，静静地聊天。
 ”
这里虽然还没有对系统实体身份进行限定，导致产生的对话sharon并不是以自己项目的身份进行的，但是我们可以看到，sharon能够成功地对自然语言任务的状态锚点进行验证，让自己的回答更加和“喝茶”更加相关。


### 1.5 锚点规划：从端点出发的递归二分

通过数据实体，sharon创新式地提供了一种进行任务路径递归细分规划的方法。

锚点规划从两端的 (1a) 与 (1b) 出发，向中间递归地寻找关键数据实体作为中间锚点，直到所有子路径可行为止。

具体而言，子规划流程以 (1a)(1b) 为端点依次调用三个组件：
- **AnchorAnalyzer（情景状态锚点分析器）**：分析两端锚点含有的数据实体（用户实体与系统实体为必有基本实体，回答还需一个进行回复的文本数据实体）；
- **RoutePlanner（任务路线规划器）**：规划 1a→1b 的一条可实现路径；
- **AnchorRoutePlanner（路线锚点规划器）**：在可实现路径上找拥有重要实体变化或中间实体出现的最重要的中间锚点（2a），或判断不需要新增锚点；

若需新增中间锚点，则对 (1a)(2a) 与 (2a)(1b) 递归执行上述子规划流程，直到所有路径确认可行为止。完整流程如下所示：

> 开始：端点 (1a)(1b)
> ↓
> 情景状态锚点分析器 —— 分析两端数据实体
> ↓
> 任务路线规划器 —— 规划 1a→1b 可实现路径
> ↓
> 路线锚点规划器 —— 判定是否新增中间锚点 2a
> ↓
> ┌── 需要新增锚点？──┐
> │ 是                │ 否
> ↓                  ↓
> 递归子规划          路径确认可行
> (1a)(2a) 与 (2a)(1b)  结束本层规划
>
> 递归直到所有路径确认可行；或者达到限定的深度：maxDepth=3 保证有限步终止。

最终的执行路径会形成一个二分递归的节点树，而执行路径就是从端点开始，沿着节点树的最外围锚点进行状态流转。

**情景状态锚点分析器**负责分析一个情景状态锚点中对应的数据实体对象。对于目标锚点状态的分析必须基于当前锚点状态进行，否则会导致不可知错误。由于本地模型不可能把所有的状态都进行直接输入，因此需要规划进行哪些当前状态锚点的描述，对于继续查看的内容则通过工具去继续查看；主要包括三方面内容：基本实体的全部内容信息、当前实体的目录、根据 RAG 检索的最相关的实体信息。目标锚点分析着重回答三个问题：增加了什么实体、减少了什么实体、哪些实体发生了内容上的变化。由于数据实体均落盘存储，状态变化都表现为文件内容变化，分析器可基于文件系统差异得出实体差异，为后续路径规划与状态验证提供输入。

**任务路线规划器**分析从当前情景锚点的实体得到目标情景锚点所要求的实体的可实现路径。在规划端点 1a 到 1b 的路线时，规划器判断哪些实体对本次任务有用，同时对长期任务中没有必要保留的实体进行清理（配合实体管理器与 RAG 检索）。由于不可能对目标状态进行全量预测，规划主要根据目标推导出三方面状态变化：增加的实体、减少的实体、内容变化的实体。任务路线规划器先对路线中的实体变化进行规划，若能与现有工具进行结构化匹配则直接调用工具完成，不使用 LLM 进行转化；自然语言任务的状态变化并非只生成一个文本即可，过程中可能仍需要调用工具。

**路线锚点规划器**从可实现路径里找到拥有重要的实体变化以及中间实体出现的最重要的一个中间情景锚点（限于模型能力，规划一个重要的即可），或判断出不需要新增锚点。中间情景锚点的判定标准是：需出现重要的数据实体或重要的数据实体发生重要的变化。重要性打分器对路径中实体变化进行打分，找出变化最大的中间锚点，将长链拆解为可验证子段，每段子路径都有明确的输入实体、输出实体与动作规约，便于后续验证与回退。执行顺序上，系统从端点依次执行已经被确认可行的、紧紧相接的最外侧的任务路线。

综合上述三个规划器，AnchorPlanner 端点到端点规划算法可归纳为以下步骤：（1）由任务路线规划器规划当前端点（如 1a、1b）之间的可实现路径；（2）判断该路径能否被现有工具结构化匹配全覆盖，若能则直接确认该路径可行、无需新增中间锚点；（3）否则由路线锚点规划器在路径中寻找最重要的中间锚点（如 2a），若找不到重要中间锚点或已达 maxDepth 上限，则确认当前路径可行；（4）若找到中间锚点，则对（1a, 2a）与（2a, 1b）两段子路径递归执行上述步骤，直至所有子路径均确认可行为止。整个算法在 maxDepth=2 约束下保证有限步终止（见定理 1）。

### 1.6 两个相邻锚点间的执行

当路径规划规划到最短的两个锚点之间，那么这两个锚点要么可以直接通过工具进行转化，或者没法再产生新的中间状态锚点。

两个相邻锚点之间的状态变化会分为三种情况。一个是重要实体的新增，一个是重要实体的减少，另外一个是重要实体内容的变化。路径的执行主要就是能解决实体的这三种情况。

为了能够判断工具之间的转化，sharon在进行工具注册的时候会进行严格的定义，来保证使用时能够填入准确的实体参数以及产生准确的实体结果。工具在注册时会在全局注册一个唯一的含语义的描述字段，在产生数据实体时要判断是否符合全局描述字段，以此能够优化工具匹配。

当两个锚点之间的状态无法直接通过工具转化，那么就使用llm进行执行转化，这里llm的调用就仅仅关注两个相邻锚点的正确流转。

### 1.7 状态验证、结构化输出与受控回退

状态验证器在每个锚点状态转移后进入新锚点时，验证当前锚点状态是否符合要求。
因为状态锚点和数据实体这样的一个架构关系，所以说可以通过验证数据实体的内容是否符合当前状态锚点的要求，来判断是否已经进入当前的系统状态，这是一种语义级的验证。
另外，执行路径线段会将执行的相关信息写入一个结构体当中；审查器同样会对该执行结构体进行审查，从而真正从语义级判断是否能够进入该状态锚点。
若验证不通过，则进行状态回退并加入错误信息开始重新规划路线。

在受控回退的实现上，框架维护一个 LIFO 状态栈（当前设计为全量压栈），每次锚点完成时 push 当前 SystemState（实体 + workspace + 立场 + 用户），验证失败时 pop 恢复完整 SystemState；回退后启动备用路径重新规划，保障闭环鲁棒性。回退的关键不变量是：回退后状态严格等于上一个稳定锚点，不会因部分执行残留副作用。这一不变量由两个设计点共同保证：一是 push 与 pop 严格 LIFO，状态恢复不会乱序；二是 SystemState 作为整体恢复，包括实体、workspace、立场、用户四类状态，避免部分恢复导致的状态不一致。

### 1.8 任务衔接

跨任务衔接通过编排层持有 lastSystemState，将上一任务的最终状态自动注入下一任务的起始锚点 1a，无需人工传递，保证任务状态的持续安全流转。对于本地小模型而言，这一设计尤为重要，这一设计使框架天然支持多轮对话与长程任务：每一轮任务的结束状态自动成为下一轮任务的起点，用户无需重复提供上下文，框架也无需在上下文窗口中累积全部历史。

任务衔接中实体会被进行管理处理，来避免实体过度膨胀的问题。具体而言，框架在每轮任务结束时将跨任务衔接所需的最小状态集（即用户、系统立场、当前目标等关键实体）持久化到独立的衔接状态文件中；下轮任务启动时只把这部分最小状态集恢复并注入到起始锚点，其余在上一轮任务中累积的工具结果、中间数据等"事"则不被带入。

实体管理器维护rag检索，其他实体在归档后通过按需检索的方式在需要时召回。由此跨任务衔接保留的是"人"与"目标"（保证连续性），而工具结果/中间数据等"事"在归档后只按需召回（避免膨胀），从而将"长流程任务的状态保持"与"上下文窗口的有限性"同时兼顾。

### 1.9 工具能力与节点规范

工具能力通过有限工具集实现，必须通过强验证规则才能完成工具的注册；系统能够自己创造工具，但需要通过工具注册认证才能使用。这一设计从框架层面保证工具集的可控性：所有进入框架的工具都经过形式验证与内容验证，避免不可信工具污染闭环系统。工具注册时在全局注册结构化的匹配字段，每个实体产生时匹配相应的全局结构化字段，若存在则加入该字段，否则为空。这一结构化匹配机制使工具调用可脱离 LLM 转化直接完成，是框架降低对小模型推理能力依赖的关键设计。

锚点规划树采用层次化命名规则：1a/1b 为基线端点（起始/最终锚点），固定命名；2a/2b… 为 depth 0 的中间锚点；3a/3b… 为 depth 1 的中间锚点；Na/Nb… 为 depth N-2 的中间锚点。前缀 = depth + 2，字母按同层出现顺序 a, b, c… 编号。每条边标注其起点和终点节点 ID，格式为 "fromId → toId"（如 "1a → 3a"、"3a → 2a"），不使用坐标点或匿名端点，以保证锚点链的可追溯性与可审计性。

## 2 项目实现的实际设计

为本设计框架实现的项目，项目地址：https://github.com/77sharp/sharon 。该框架已落地为 TypeScript 工程，本节针对第 1 节中三个最核心的设计理念——实体落盘管理（理念 2、9、11）、语义级验证（理念 19、20）、结构化工具匹配（理念 4、14）——给出项目自身的实际解决方案，以印证框架设计的工程可行性。

### 2.1 实体爆炸的问题

框架将工作目录数据作为实体对象并落盘存储，是可信验证的基础，但带来一个直接副作用：长流程任务中实体不断累积，最终撑爆本地小模型有限的上下文窗口。**项目由"实体管理器（EntityManagerModule）"与"上下文构造器（ContextBuilderModule）"两个模块联合解决这一问题**：实体管理器负责"什么时候淘汰、按什么标准淘汰、低价值实体去了哪里"；上下文构造器负责"剩下那么多实体中，LLM 真正该看到哪些"。两者协同工作，而非简单的删除或截断。

**（1）实体重要性评分（ImportanceScorer）**。每个实体在产生时即获得一个 0–1 的重要性分数，评分综合考虑实体类型权重、依赖链深度、验证状态、大文件惩罚、标签与任务相关性等多维因素（[importance-scorer.ts](file:///home/mulin/workspace/sharon/src/core/anchor/importance-scorer.ts) 的 `score` 方法）。该分数是后续清理与上下文选取的统一依据，避免"一刀切"的淘汰策略。

**（2）实体管理器的非破坏性归档**。项目在 [entity-manager-module.ts](file:///home/mulin/workspace/sharon/src/core/modules/entity-manager-module.ts) 中实现实体生命周期管理，核心策略是"归档而非删除"：

- 受保护类型永不清理：`user_input`、`system_stance`、`user_profile` 三类基本实体（对应 1.2 节用户实体与系统实体）；
- 被其他实体依赖的实体不清理（`findByDependency` 检查依赖活跃性）；
- 被 `lastSystemState` 保护的实体不清理（跨任务衔接的实体）；
- 其余实体若重要性分数低于阈值 `DEFAULT_EVICT_THRESHOLD = 0.15`，则归档到 workspace 下的 `.sharon/entities/_archive/` 目录（写 JSON 文件后再从内存仓库移除），而非直接删除。

这一非破坏性设计保证了可信审计的需求——任何被清理的实体均可从归档目录恢复，不会因清理导致状态不可追溯。

**（3）实体管理器的 RAG-lite 语义检索**。为在大量实体中找到与当前任务最相关的子集，实体管理器在 `search()` 方法中实现了两阶段检索（不引入 embedding 依赖，复用已有 LlmModule）：

- 阶段 1——关键词召回（`keywordRecall`）：从查询文本中提取关键词（英文按空白和标点分词、长度 ≥ 2；中文提取 bigram/trigram），对仓库所有实体的 summary / tags / content（取前 500 字）做关键词匹配打分（权重 0.5/0.3/0.2），按分数降序取 top 20（`MAX_KEYWORD_CANDIDATES`）作为候选。受保护类型不参与检索。
- 阶段 2——LLM 精排（`llmRerank`）：对候选集构造 prompt，让 LLM 对每条 0–1 打分并给出 reason，输出 JSON 数组；未被 LLM 评分的候选回退到关键词分数；LLM 不可用或解析失败时整体回退到关键词分数，保证降级不阻断检索。

这一设计使规划器在路线规划前（`enrichStartEntities`）能为锚点补充语义相关但类型不同的实体，避免遗漏关键上下文。

**（4）上下文构造器的 token 预算控制**。在 [context-builder-module.ts](file:///home/mulin/workspace/sharon/src/core/modules/context-builder-module.ts) 的 `buildForAnchor` 中，上下文构造严格按 token 预算选取实体：先用 `scorer.scoreAll` 对所有实体打分，再用 `scorer.sortByImportance` 按重要性排序，最后在 token 预算内（`estimateTokens` 估算）选取高重要性实体组装消息。低价值实体不会进入上下文，从根本上避免实体爆炸撑爆窗口。

**（5）锚点规划深度约束**。在 [anchor-planner-module.ts](file:///home/mulin/workspace/sharon/src/core/modules/anchor-planner-module.ts) 中，`maxDepth=2` 限制递归深度、`maxSegments=5` 限制总段数、`importanceThreshold=0.4` 限制中间锚点选取，三者共同避免路径过度分支导致的上下文膨胀（与定理 1 对齐）。

综上，项目通过"实体管理器的评分 + 非破坏性归档 + RAG 检索"与"上下文构造器的 token 预算"以及"锚点规划器的深度约束"五重约束的协同，在不损失可信性的前提下解决了实体爆炸问题。实体爆炸不是单点问题，而是产生—积累—检索—选取—退出五个环节都要各自抑制的工程问题；任一环节缺失都会让其余四个环节的努力失效。这一协同设计，正是项目能够在长流程任务下保持上下文可控的工程基础。

### 2.2 如何语义级验证

第 1.7 节提出"三层语义验证"与"执行路径写入结构体后由审查器做语义级判定"，本节给出项目的实际实现。该实现源于 spec `execution-record-review`，其设计动机是解决旧验证器的三个缺陷：反问式回答全通过（LLM 给出"如何让我帮你…"被当成有效输出）、空响应无限重试（EFSM 137 次重试才放弃）、结构化缺失（模块间通信没有结构化包装）。

**（1）执行路径记录结构体（PathExecutionRecord）**。项目在 [path-execution-recorder-module.ts](file:///home/mulin/workspace/sharon/src/core/modules/path-execution-recorder-module.ts) 中实现透明记录器，嵌入 anchor inner loop 的 build-and-call / execute-tools / emit-and-stance 三步，每次 transition 产生一份结构体，包含五类字段：

- LLM 交互全记录（`llmExchanges`，每次调用一条，含输入 prompt 与输出 rawContent）；
- 工具执行记录（`toolExecutions`，含 toolName / success / error / durationMs）；
- 实体变更追踪（`entityChanges`，含 entityType / changeType / summary）；
- 路径执行指标（`metrics`，含 totalRounds / totalTokens / toolFailureRate / llmRefusalCount / confidence）。

这一结构体是语义验证的客观输入，替代了旧验证器只能看到 `AnchorContext.getOutput()` 最终内容的片面视角。

**（2）目标锚点状态需求（AnchorStateRequirement）**。目标锚点声明的状态需求被结构化为 `AnchorStateRequirement`（[execution-types.ts](file:///home/mulin/workspace/sharon/src/core/anchor/execution-types.ts) 的 `deriveAnchorRequirement`），包含 `requiredEntities`（必填实体类型与描述）、`qualityConstraints`（质量提示）等字段，作为审查的对照基准。

**（3）LLM 主导的多维审查（ExecutionReviewerModule.review）**。项目在 [execution-reviewer-module.ts](file:///home/mulin/workspace/sharon/src/core/modules/execution-reviewer-module.ts) 的 `review()` 方法中实现语义级验证，核心是一次 LLM 调用综合判定四个维度（`ReviewDimension`）：

> execution_quality（执行质量：token/延迟/重试是否合理）
> llm_reliability（LLM 可靠性：是否空响应/拒绝/答非所问，semantic_match 为核心判定）
> tool_success（工具成功率：无工具时 skip）
> entity_completeness（实体完整性：必填实体是否全部产出）

LLM 接收的输入包括：用户原始问题、锚点需求、执行指标、最近 3 次 LLM 交互、工具执行记录、实体变更记录，输出为结构化 JSON（含每维度 status / score / evidence / remedy + overall + confidence + suggestedAction）。这一设计的关键在于：审查器同时看到"执行了什么"（record 结构体）与"应该达到什么状态"（锚点需求），从而真正从语义级判断是否进入目标锚点，而非简单文本匹配。

**（4）建议动作驱动闭环决策（SuggestedAction）**。审查报告返回 `suggestedAction`，取值为 `proceed`（通过，进入下一锚点）、`replan`（失败，回退并重新规划）、`retry_last_step`（如工具全 timeout，重试上一步）、`human_review`（置信度低，人工介入），直接驱动 EFSM 的回退/重试/继续决策，使验证结果与闭环控制紧密耦合。

**（5）兼容与降级**。旧 7 个验证器（output_exists / output_non_empty / output_type_match / file_exists / file_is_valid / output_quality / state_match）以兼容模式保留（`listBuiltinVerifiers` 暴露）；当 LLM 不可用或 JSON 解析失败时，`fallbackChecks` 返回默认 pass + warn，避免因审查器自身故障误拦截任务，保证闭环鲁棒性。

综上，项目通过"记录结构体 + 结构化锚点需求 + LLM 多维审查 + 建议动作驱动决策 + 兼容降级"五位一体，将第 1.7 节的语义级验证理念落地为可运行的代码，解决了旧验证器"只看最终输出、无法判定答非所问"的根本缺陷。

### 2.3 如何避免工具调用对模型推理能力的依赖

第 1.8 节提出"工具注册时在全局注册结构化的匹配字段，使工具调用可脱离 LLM 转化直接完成"，本节给出项目的实际实现（spec `structured-tool-matching`）。其设计动机是：原 `RoutePlanner` 含三阶段匹配（结构化 → 文本 fallback → LLM 语义），文本 fallback 依赖 `tool.name + tool.description` 字符串包含匹配，容易误匹配（如 `user_input_field` 也会被匹配为 `user_input`），且对工具描述措辞敏感。

**（1）工具侧强类型声明**。工具在注册时（[tool-registrar-module.ts](file:///home/mulin/workspace/sharon/src/core/modules/tool-registrar-module.ts)）必须显式声明 `produces: DataEntityType[]` 与 `consumes: DataEntityType[]` 两个强类型字段（而非 `string[]`），编译期保证拼写正确，这是结构化匹配的前提。实体侧保持纯净——`DataEntity` 只有 `type: DataEntityType`，不携带任何工具元信息，因为实体产生时没有"应该用什么工具"的语义，这是规划器的责任。

**（2）纯结构化匹配公式**。在 [route-planner.ts](file:///home/mulin/workspace/sharon/src/core/anchor/route-planner.ts) 的 `findMatchingTools` 方法中，工具匹配只有一个阶段、一个公式：

> tool.consumes ⊇ startTypes  AND  tool.produces ⊇ goalTypes

其中 `coversAll` 方法（行 163-172）判断工具声明的类型集合是否覆盖所需类型集合。满足该公式的工具直接调用执行，不经过 LLM 转化。

**（3）删除文本 fallback 与 LLM 语义匹配**。项目明确删除了 `planRouteWithLLM` 与 `matchToolsSemantic`，代码注释（route-planner.ts:10-11）明确标注"文本 fallback 已移除"、"所有工具必须在注册时显式声明 produces/consumes"。spec 亦明确不支持文本 fallback，所有工具匹配走纯结构化。

**（4）LLM 的边界**。LLM 不参与工具匹配，仅在"中间步骤规划"层（`suggestIntermediateEntities` 找中间实体）介入；在 0b 目标锚点推断时参考工具能力清单作为软约束（优先选有工具 produce 的实体类型），但允许推断"无工具可处理"的目标，保留 LLM 灵活性。

综上，项目通过"工具强类型声明 + 纯结构化匹配公式 + 删除文本 fallback + 明确 LLM 边界"四点，使工具调用在小模型推理能力不足时仍可稳定完成，是框架降低对小模型推理精度依赖的关键工程落地点。

### 对于同样的任务和同样的模型，为什么sharon框架的任务规划能够比react框架更加优秀？
其实在还没有想到数据实体的概念之前，对于任务执行的细分规划其实是没有一个好的方法的。而数据实体的出现，给任务进行递归划分提供了一种思路，即通过小模型运算的累积可以达到一个更大的模型的任务能力。
它并不需要推理出任务执行路径上的每一步，只需要其中任意一步就可以。
实际上，react框架其实是必须从起始锚点依次推理出相邻的中间锚点的任务规划方法，必须正确推理出下一个唯一锚点。
sharon框架是通过递归只需要推理出路径中的某一个中间锚点的任务规划方法。
Sharon路径规划想要达到正确路径的推理准确性要求要比react框架明显较小。

## 3 应用场景

Sharon 框架的设计目标精确对齐"**数据不出域、模型可下沉、任务需可信**"三大共性特征，典型应用场景如下。

### 3.1 企业部门涉密的封闭信息系统

涉密封闭信息系统的特征是：敏感数据不得外流云端 LLM；任务链涉及多工具协同（检索、取数、生成）且需可审计。Sharon 的适配点在于：本地小模型部署保障数据不出域；workspace 作为封闭执行环境隔离任务边界；状态锚点作为可审计轨迹，每一步状态变化均可追溯；失败回退保障涉密数据无副作用。典型用例包括涉密文档的受控摘要生成、内部数据库的受控查询与报表生成、保密流程的对话式问答。其中，涉密审计性依托第 2 章创新点 2（闭环系统状态演化观，提供 workspace 内可审计的状态轨迹）与创新点 4（递归式锚点规划，提供可审计的锚点链），涉密数据无副作用依托创新点 6（LIFO 状态栈回退，保证失败不残留副作用），数据不出域依托创新点 1（第一原则范式替代，使框架可下沉至本地小模型部署）。

### 3.2 含用户隐私的移动终端

含用户隐私的移动终端场景特征是：隐私数据（短信、相册、通讯录、健康数据）不出端；端侧算力受限，仅能运行 9B/12B 量级模型；任务需低延迟、可中断、可回退。Sharon 的适配点在于：端侧本地小模型部署保障隐私不出端；数据实体落盘即用户原始数据，状态锚点规划对短上下文友好；失败回退避免误操作隐私资产。典型用例包括端侧智能助手（日程管理、短信分类、相册整理）、隐私敏感的本地问答与摘要。其中，对话与任务统一处理依托创新点 3（任务统一模型，使助手类应用无需分流模板），端侧算力受限依托创新点 1（第一原则范式替代，使框架适配小模型），避免误操作隐私资产依托创新点 6（LIFO 状态栈回退）。

### 3.3 工业控制系统与关键信息基础设施

工业控制系统与关键信息基础设施场景特征是：指令执行后果严重、可逆性差；需对每次工具调用做语义级验证。Sharon 的适配点在于：三层验证器守护每步动作，提供指令级语义验证；状态快照支持受控回退，使错误指令可逆；闭环执行避免开环 agent 失控。典型用例包括受控运维指令生成、工业流程的对话式巡检。其中，指令级守护依托创新点 5（三层语义验证器），受控可逆依托创新点 6（LIFO 状态栈回退），避免开环失控依托创新点 1（第一原则范式替代，将开环改造为闭环）。

### 3.4 共性特征归纳

上述三类场景共同约束可归纳为"数据不出域、模型可下沉、任务需可信"三大共性特征。Sharon 框架通过本地小模型部署实现数据不出域与模型可下沉，通过显式状态锚点、三层语义验证与受控回退实现任务可信，是其设计目标的精确对齐。这一对齐使 Sharon 在涉密、隐私、关键基础设施等高可信场景下具备差异化价值。

## 4 局限性与未来工作

### 4.1 框架层面的局限

Sharon 框架当前尚处于理论建构与原型验证阶段，本文论述以设计原理与框架理念为主，未提供与 ReAct、Reflexion、LangGraph 等基线在 GAIA[13]、τ-bench[14]、SWE-bench[15]等基准上的量化对比数据，这是当前最主要的局限。框架的实际工作效果有待通过系统化的基线对比实验加以验证。

### 4.2 工具集与场景覆盖限制

框架当前工具集覆盖范围有限，主要支持文件操作、Web 搜索、Shell 命令等类别，对领域特定工具（如专业数据库查询、行业 API）的支持需要进一步扩展。工具注册认证机制虽已在框架层面定义，但工具能力的形式化验证深度仍有提升空间。此外，框架在多 agent 协作场景下的扩展可能性尚未探索。

### 4.3 未来工作

未来工作包括：（1）在 GAIA、τ-bench、SWE-bench 等基准上与 ReAct、Reflexion、LangGraph 等基线进行系统化对比实验，提供量化证据；（2）开展消融实验，验证框架各组件（锚点规划、三层验证、回退机制）的贡献；（3）进行 Scaling 实验，绘制模型规模与成功率的关系曲线；（4）扩展工具集与领域适配，特别是在涉密封闭与移动终端场景下的实地验证；（5）探索框架在多 agent 协作场景下的扩展可能性。

## 5 结论

本文针对本地小模型长流程应用的可信化问题，提出了基于状态锚点与数据实体的闭环式本地模型可信应用框架 Sharon。框架以"锚点=状态、路径=执行"为第一原则，对 ReAct"自由动作"范式进行范式级替代；确立以闭环系统为环境主体的状态演化观，使 workspace 作为封闭执行环境、数据实体作为状态具象载体；通过数据实体存在性统一工具调用任务与自然语言对话任务，无需预设分流模板；设计端点到端点的递归二分锚点规划算法，在 maxDepth=2 约束下保证规划终止性；构建 intermediate / preStanceOutput / output 三层语义验证器，从语义级判定状态进入；基于 LIFO 状态栈快照实现失败回退与备用路径重规划，保障闭环鲁棒性。框架精确对齐"数据不出域、模型可下沉、任务需可信"三大共性特征，在企业部门涉密封闭信息系统、含用户隐私的移动终端、工业控制系统与关键信息基础设施等场景下具有差异化应用价值，为填补"面向本地小模型的闭环可信应用框架"领域空白提供了理论意义与框架参考。

## 参考文献

[1] YAO S, ZHAO J, YU D, et al. ReAct: Synergizing Reasoning and Acting in Language Models[C]//IEEE. 11th International Conference on Learning Representations. New York: IEEE, 2023.

[2] SCHICK T, ITTYCHERIAH A, ZOPH B, et al. Tool Learning with Foundation Models[J]. arXiv preprint, 2023.

[3] TOUVRON T, LACROIX T, et al. Llama 2: Open Foundation and Fine-Tuned Chat Models[J]. arXiv preprint, 2023.

[4] 沈昌祥, 张焕国, 王怀民, 等. 可信计算的研究与发展[J]. 中国科学：信息科学, 2010, 40(2): 139-166.

[5] SHINN N, CASSANO F, BERMAN E, et al. Reflexion: Language Agents with Verbal Reinforcement Learning[C]//IEEE. 37th Conference on Neural Information Processing Systems. New York: IEEE, 2023.

[6] MADAAN A, TANDON N, GUPTA P, et al. Self-Refine: Iterative Refinement with Self-Feedback[C]//IEEE. 37th Conference on Neural Information Processing Systems. New York: IEEE, 2023.

[7] GOU Z, XU Z, YU D, et al. CRITIC: Large Language Models Can Self-Correct with Tool-Interactive Critiquing[J]. arXiv preprint, 2023.

[8] LANGCHAIN-AI. LangGraph: Building Stateful Multi-Actor Applications with LLMs[EB/OL]. (2024-01-15) [2026-07-27]. https://github.com/langchain-ai/langgraph.

[9] WU Q, BANSAL M, ZHANG J, et al. AutoGen: Enabling Next-Gen LLM Applications via Multi-Agent Conversation[J]. arXiv preprint, 2023.

[10] HONG S, ZHUGE M, CHEN J, et al. MetaGPT: Meta Programming for Multi-Agent Collaborative Framework[C]//IEEE. 12th International Conference on Learning Representations. New York: IEEE, 2024.

[11] WANG Z, CAI M, HAN Y, et al. Voyager: An Open-Ended Embodied Agent with Large Language Models[J]. arXiv preprint, 2023.

[12] SCHICK T, DW Z, DESHCINSKI M, et al. Toolformer: Language Models Can Teach Themselves to Use Tools[C]//IEEE. 37th Conference on Neural Information Processing Systems. New York: IEEE, 2023.

[13] MIALON M, FOURRIER R, SWIFT C, et al. GAIA: A Benchmark for General AI Assistants[J]. arXiv preprint, 2023.

[14] YAO Z, YAO M, YU T, et al. τ-bench: A Benchmark for Tool-Agent-User Interaction in Real-World Domains[J]. arXiv preprint, 2024.

[15] JIMENEZ C J, YANG J, WETTIG A, et al. SWE-bench: Can Language Models Resolve Real-World GitHub Issues?[C]//IEEE. 12th International Conference on Learning Representations. New York: IEEE, 2024.

[16] TRUSTED COMPUTING GROUP. TCG Specification Architecture Overview[S]. Beaverton: Trusted Computing Group, 2007.

[17] DELL'ACQUILA A, DI CARO L, MARRELLA A, et al. Finite-State Transducers for Dialogue Management[J]. Data & Knowledge Engineering, 2022.

[18] A21.AI. Agent Load Balancing: When to Route to Small vs Large Models[EB/OL]. (2026-01-15) [2026-07-30]. https://a21.ai/agent-load-balancing-when-to-route-to-small-vs-large-models/.

[19] OLSSON M. Five Multi-Model Patterns That Cut Token Costs — and Keep Your Data Where You Want It[EB/OL]. (2026-06-12) [2026-07-30]. https://berget.ai/en/blog/five-patterns-for-multi-model-stack.

[20] BRYANT P. Small Language Models in Agentic AI: Master Prompt v2.0[EB/OL]. (2025-08-20) [2026-07-30]. https://digitalthoughtdisruption.com/2025/08/20/small-language-models-agentic-ai-master-prompt-v2/.

[21] 17 种智能体（Agent）架构全景解析：演进逻辑、工程价值与落地实践[EB/OL]. CSDN, (2026-04-14) [2026-07-30]. https://blog.csdn.net/Y525698136/article/details/159720776.

## 基金项目

××基金项目（项目编号：××××）

## 作者简介

作者1（19××—），性别，籍贯，职称，学位，主要研究方向为×××。
作者2（19××—），性别，籍贯，职称，学位，主要研究方向为×××。

## 通信作者

姓名 邮箱
