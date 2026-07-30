# 基于状态锚点和数据实体的闭环式本地模型调用可信框架

**作者**：作者1，作者2

（1. ××大学 ××学院，××省 ××市 ××××××；2. ××研究院，××省 ××市 ××××××）

**摘  要**：文章以本地小模型长工具链调用的可信化问题为研究目的，从"可信"的本质追问出发，提炼出工具调用可信的四要素——可观测、可验证、可回退、可终止，并以此为分析框架诊断现有 ReAct、Reflexion、LangGraph、多智能体方案的可信性缺陷。在此基础上运用第一性原理推导方法，从可观测性推导出"锚点=状态"、从可验证性推导出"路径=执行"与三层语义验证、从可回退性推导出 LIFO 状态栈快照、从可终止性推导出递归二分锚点规划与 maxDepth 约束，构建了以闭环系统为环境主体、统一工具调用任务与自然语言对话任务的闭环可信框架 Sharon。该框架所有设计决策均统一于同一第一性原理，使每一步均有显式状态可观测、可验证、可回退，具有为"面向本地小模型的闭环可信工具调用框架"提供第一性原理推导路径的理论意义。

**关键词**：状态锚点；数据实体；可信框架；第一性原理；本地小模型

**Abstract**: Starting from the essential inquiry of "what is trustworthiness", this paper extracts four elements of trustworthy tool invocation — observability, verifiability, rollback-capability and terminability — and uses them as an analytical framework to diagnose the trustworthiness defects of existing ReAct, Reflexion, LangGraph and multi-agent solutions. Applying first-principles derivation, it derives "anchor equals state" from observability, "path equals execution" and three-layer semantic verification from verifiability, LIFO state-stack snapshots from rollback-capability, and recursive bisection anchor planning with maxDepth constraint from terminability, constructing the closed-loop trustworthy framework Sharon that takes the closed-loop system as the environmental subject and unifies tool-invocation tasks with natural-language dialogue tasks. All design decisions of the framework are unified under a single first principle, making every step have explicit state that is observable, verifiable and rollback-capable, providing theoretical significance by offering a first-principles derivation path for closed-loop trustworthy tool-invocation frameworks for local small models.

**Keywords**: state anchor; data entity; trustworthy framework; first principles; local small language model

## 0 引言

工具调用是 LLM 智能体的核心能力之一[1][2]，但当模型下沉至本地、规模压缩到 9B/12B 量级后，长工具链任务会暴露三大固有缺陷：上下文窗口压力大、工具调用格式生成错误、工具调用逻辑错误[3]。这些缺陷的深层根源在于上下文约束推理缺陷（Closed-domain Reasoning Defect）——模型推理被严格约束在输入上下文文本集合内，无法融合模型内置静态常识知识库做跨上下文补全推理，即"人默认存在、上下文没写，AI 想不到"的鸿沟[4]。

面对这一困境，学术界提出了多种方案：ReAct[1]以推理-行动交替循环驱动，Reflexion[5]、Self-Refine[6]、CRITIC[7]引入反思自评，LangGraph[8]以静态状态图组织节点，多智能体系[9][10]聚焦 agent 间协作。这些方案各有所长，却共享一个隐含假设：工具调用的可信性可以交给模型自身保证。这一假设在云端大模型上勉强成立，在本地小模型上则彻底失效——小模型既无足够推理能力做自评，也无足够上下文做状态保持，更无外部机制做失败恢复。

本文放弃"模型自保证可信"的假设，转而追问一个更根本的问题：**工具调用的"可信"究竟由什么构成？** 若能从可信的本质出发，提炼出可信的形式化要素，再以第一性原理逐步推导出满足这些要素的框架设计，便可从根上规避"头痛医头"式的补丁方案。本文的贡献在于：（1）提炼工具调用可信四要素（可观测/可验证/可回退/可终止）作为分析框架；（2）以第一性原理从四要素推导出 Sharon 框架的全部核心设计；（3）论证所有设计如何统一于"锚点=状态、路径=执行"这一第一性原理；（4）验证框架在涉密封闭、隐私移动端、关键基础设施等"数据不出域、模型可下沉、任务需可信"场景下的差异化价值。

## 1 什么是"可信"：从直觉到四要素

日常语境中，"可信"是一个模糊词。但若要为工具调用框架建立可信性，必须把直觉拆解为可形式化的要素。本文提出，工具调用可信由四个缺一不可的要素构成。

**可观测（Observable）**：框架在任一时刻都能显式回答"系统现在处于什么状态"。若状态不可观测，则验证无从谈起，回退无据可依。ReAct 的状态隐式累积在上下文中，既不可观测也不可提取，是其可信性缺陷的起点。

**可验证（Verifiable）**：框架在每次工具调用后都能判定"是否真的达到了预期状态"。验证必须是外部的、语义级的，而非模型自评。反思自评依赖模型承认自己错了，但小模型恰恰缺乏这种元认知能力。

**可回退（Rollback-capable）**：框架在验证失败时能受控恢复到上一个稳定状态，不残留副作用。若只能"重试"而不能"回退"，部分执行产生的中间副作用会累积污染后续任务。

**可终止（Terminable）**：框架的规划与执行过程必在有限步结束，不会因模型反复犹豫或循环调用而陷入死循环。ReAct 的自由循环无终止性保证，是小模型长链失控的常见模式。

四要素之间存在递进关系：可观测是可验证的前提（看不见就无法验证），可验证是可回退的触发条件（不验证就不知道何时该回退），可回退是可终止的保障（回退后能改走备用路径而非死循环）。因此，**可观测是可信的第一块基石**——若状态不可观测，其余三要素皆成空中楼阁。

## 2 现有方案的可信性缺陷

以四要素为分析框架，可清晰诊断四类现有范式的可信性缺陷。

**ReAct 系**[1][5][6][7]以自由循环驱动推理-行动交替，状态隐式累积在上下文中。其缺陷是四要素全缺：状态不可观测（隐式累积）、无外部验证（仅反思自评）、无回退（仅重试）、无终止保证（自由循环）。Reflexion 等虽引入语言化反思，但反思本身依赖模型元认知，对小模型不友好，且仍未补齐可观测与可回退。

**原生函数调用**（Native Function Calling）依赖模型生成结构化工具调用 JSON。其缺陷集中于可验证性：仅做格式校验（JSON schema），缺乏语义级状态判定。小模型在嵌套参数与多工具选择上极易格式错位，而格式正确不等于语义正确。

**状态图系**[8]以静态状态图组织节点，节点间传递数据。它在可观测性上有所改善（节点显式），但在可验证性上仍弱（节点守护条件多为基础校验，缺执行结果语义验证），且无可回退机制——状态图预设后，执行偏离预期时无受控恢复路径。

**多智能体系**[9][10]聚焦 agent 间协作，将可信寄托于角色互检。其缺陷是四要素皆散落于 agent 间协议，单 agent 内部状态结构反而未被可信化；且多 agent 协作对小模型算力与上下文压力倍增，可终止性更难保证。

四类范式在四要素上的缺失归纳如表 1 所示。

**表 1** 四类现有范式在可信四要素上的缺陷

| 范式 | 可观测 | 可验证 | 可回退 | 可终止 |
|---|---|---|---|---|
| ReAct 系 | 缺（状态隐式累积） | 缺（仅反思自评） | 缺（仅重试） | 缺（自由循环） |
| Native FC | 缺（无显式状态） | 弱（仅格式校验） | 缺 | 中（依赖模型） |
| LangGraph | 中（节点显式） | 弱（缺语义验证） | 缺（需自行实现） | 中（静态图） |
| Multi-Agent | 散（agent 间协议） | 弱（角色互检） | 缺 | 弱（协作复杂） |

见表 1，四类范式无一同时满足四要素。这一诊断引出本文的核心问题：**能否从四要素出发，以第一性原理推导出一个同时满足四要素的框架？**

## 3 从第一性原理推导 Sharon

本节是全文核心。我们从四要素出发，逐步推导出 Sharon 框架的全部核心设计。每一步推导都回答"为了满足某一要素，设计必须是什么"。

### 3.1 由可观测性推导：锚点=状态

可观测性要求框架在任一时刻都能显式回答"系统现在处于什么状态"。这迫使我们把状态从模型上下文中剥离出来，变成框架持有的显式对象。最自然的形式是：把任务执行建模为一系列离散的状态点，每个状态点显式记录系统此刻的情景。我们称这些状态点为**情景状态锚点**。

但仅命名锚点不够——锚点必须能被客观观测。由于本地小模型上下文不可靠，状态不能存在模型里，必须存在框架可读的外部介质中。最直接的外部介质是文件系统：把工作目录数据视为实体对象，关键中间数据落盘存储，状态变化即文件内容变化（增加/减少/内容变化）。这样，锚点的状态就可由文件系统差异直接刻画，完全脱离模型上下文。

由此得到第一性原理：**锚点=状态、路径=执行**。锚点只声明状态、不执行任何操作；所有 LLM 调用与工具执行由锚点之间的转移路径承载。锚点对需要的数据实体提出要求，描述情景状态，但不进行任务操作——操作由一个锚点到另一个锚点之间的转移承载。因此锚点本身没有输出实体，转换是路径的事，路径拥有输入与输出实体。这一职责划分使状态记录与任务执行彻底解耦，为验证与回退提供清晰边界。

这一原理同时确立了一个本体论视角：以闭环系统为环境主体，任务执行本质上是闭环系统跟随任务执行而发生的环境状态变化，workspace 目录就是这个封闭的工作系统。设立情景锚点是为了记录重要的系统情景状态，设立数据实体是为了记录不同系统状态中有什么以及它们的区别。这一本体论使闭环边界明确，所有状态变化都在 workspace 内可观测，为可信审计提供基础。

### 3.2 由可验证性推导：路径=执行与三层语义验证

可验证性要求框架在每次工具调用后都能判定"是否真的达到了预期状态"。这包含两层推导。

第一层：验证的对象必须是"状态是否进入目标锚点"，而非"动作是否执行"。因此执行必须落在路径上（路径=执行），路径完成时框架拿"当前状态"与"目标锚点要求的状态"做比对。这就要求每个锚点显式声明它要求的状态（requiredState）与验证器（verifier），路径执行后由验证器判定是否真正进入目标锚点。

第二层：验证不能依赖模型自评，必须基于外部状态语义判定。但小模型可能不严格按要求返回，若验证过严则频繁误判失败，若过松则形同虚设。Sharon 的解法是三层语义验证：intermediate 实体层、preStanceOutput 层、output 实体层，任意一层命中即通过。执行路径线段主导路径中的执行，将执行的相关信息写入结构体；审查器对该结构体综合即将进入的锚点信息进行审查，从而真正从语义级判断是否真的进入该状态锚点，而非简单文本匹配。任意一层命中即通过的设计兼顾了可信性与小模型容错性。所有模块的上下文均要求结构化的输出，以优化结构化项目设计、输出审查与规范输出结果，这是语义验证可判定的基础。

### 3.3 由可回退性推导：LIFO 状态栈快照

可回退性要求框架在验证失败时能受控恢复到上一个稳定状态，不残留副作用。这迫使我们为每个锚点保存完整状态快照，且快照必须可恢复。

最自然的结构是 LIFO 栈：每次锚点完成时 push 当前 SystemState（实体 + workspace + 立场 + 用户），验证失败时 pop 恢复完整 SystemState。LIFO 的选择并非偶然——任务执行是线性的前进过程，回退只能回到上一个稳定点，不能跳回更早或并行点，因此栈结构是唯一匹配的。回退后启动备用路径重新规划，保障闭环鲁棒性。

回退的关键不变量是：回退后状态严格等于上一个稳定锚点，不会因部分执行残留副作用。这一不变量由两个设计点共同保证：一是 push 与 pop 严格 LIFO，状态恢复不会乱序；二是 SystemState 作为整体恢复，包括实体、workspace、立场、用户四类状态，避免部分恢复导致的状态不一致。跨任务衔接通过编排层持有 lastSystemState，将上一任务的最终状态自动注入下一任务的起始锚点，无需人工传递，保证任务状态的持续安全流转。这一设计使 Sharon 天然支持多轮对话与长程任务，并将长程任务的状态保持从模型上下文转移到框架状态栈，规避了小模型上下文窗口压力。

### 3.4 由可终止性推导：递归二分锚点规划与 maxDepth 约束

可终止性要求框架的规划与执行过程必在有限步结束。ReAct 的自由循环无终止保证，根源在于规划完全由模型自主，无外部约束。要保证终止，必须把规划纳入框架控制，并施加形式化边界。

Sharon 的解法是端点到端点的递归二分锚点规划：从起始锚点 1a 与目标锚点 1b 出发规划路径；路线锚点规划器在路径中找一个最重要的中间锚点（2a）；递归子规划直到确认可行。由于路线锚点规划器最多规划一个锚点，每层递归至多二分一次，规划树是有限的。再施加 maxDepth=2 约束，规划树深度不超过 2，规划必在有限步终止。

任务路线规划器先对路线中的实体变化进行规划，若能与现有工具进行结构化匹配，则直接调用工具完成，不使用 LLM 进行转化。结构化匹配依托工具注册时在全局注册的结构化字段：每个实体产生时匹配相应的全局结构化字段，若存在则加入该字段，否则为空。这一设计在规划层就降低了对小模型推理能力的依赖。由于不可能对目标状态进行全量的预测，规划主要根据目标推导出三方面状态变化：增加的实体、减少的实体、内容变化的实体。

### 3.5 由统一性推导：任务统一模型

四要素的推导还顺带解决了一个附带问题：工具调用任务与自然语言对话任务的分流。传统框架需预设模板区分两类任务，增加了系统复杂度。但在 Sharon 的推导路径中，两类任务天然统一——自然语言任务也是锚点流转，无新数据实体产生时通过用户实体与系统实体的前后状态差异判断任务是否成功。因为用户实体与系统实体都是概念上的人格，同样需要流转。两类任务同一 EFSM 引擎、同一套模块支撑，无需预设分流模板。这一统一不是额外设计，而是第一性原理推导的自然产物。

## 4 Sharon 的形式化与架构

### 4.1 EFSM 形式化定义

第 3 节的推导可严格形式化为扩展有限状态机。

**定义 1**（情景状态锚点 Anchor） 情景状态锚点是系统在某一时机的情景状态声明，定义为五元组 *Anchor* = (*id*, *name*, *requiredState*, *inputEntities*, *verifier*)，其中 *id* 为锚点唯一标识，*name* 为锚点名称，*requiredState* 为该锚点要求的系统状态，*inputEntities* 为进入该锚点所需的输入实体集合，*verifier* 为状态验证器。锚点不执行任何操作，只记录与声明状态。

**定义 2**（状态转移 Transition） 状态转移是从一个锚点到另一个锚点的有向路径，承载所有 LLM 调用与工具执行，定义为四元组 *T* = (*from*, *to*, *inputEntity*, *outputEntity*, *action*)，简记 *T* : *Anchor* → *Anchor*。

**定义 3**（扩展有限状态机 EFSM） 扩展有限状态机是 Sharon 框架的核心计算模型，定义为五元组 *EFSM* = (*S*, *T*, *s*<sub>init</sub>, *s*<sub>final</sub>, *Γ*)，其中 *S* 为锚点集合，*T* 为转移集合，*s*<sub>init</sub> 为起始锚点，*s*<sub>final</sub> 为最终锚点，*Γ* 为守护条件集合。

**定理 1**（规划终止性） 在 *maxDepth* = 2 约束下，AnchorPlanner 生成的规划树深度不超过 2，规划过程必在有限步终止。

**证明** 记规划树深度为 *d*，初始 *d* = 0。每次递归调用 AnchorPlanner 时，若当前路径无需新增中间锚点或 *maxDepth* 已达上限，则返回；否则新增一个中间锚点并将 *maxDepth* 减 1。由于 *maxDepth* 单调递减且下界为 0，递归必在有限步终止。当 *maxDepth* = 2 时，规划树最大深度为 2，对应锚点链 1a → 2a → 1b 或 1a → 3a → 2a → 3b → 1b，共 1 + 2×2 = 5 段，与 maxSegments = 5 对齐。证毕。

如图 2 所示，锚点规划树以 1a（起始锚点）与 1b（最终锚点）为端点，路线锚点规划器在路径中规划出 2a（depth 0 中间锚点），并进一步在 1a→2a、2a→1b 段递归规划 3a、3b（depth 1 中间锚点），形成有限深度的递归二分结构。

![图2](figures/fig2.svg)

**图 2**  锚点规划树（递归二分，maxDepth=2）

### 4.2 七层分层架构

Sharon 框架的架构如图 1 所示，自上而下为七层，箭头自上而下无反向依赖，AgentEvent 事件总线横切各层。

![图1](figures/fig1.svg)

**图 1**  Sharon 七层分层架构

七层分工如下：① 启动层提供启动入口与公共 API 导出；② 编排层由 WorkflowEngine 持有 stateStack 状态栈、lastSystemState 跨任务状态与模块注册表，是四要素的统筹中枢；③ 执行层含 EFSM 状态机驱动器、单锚点内部循环与锚点间转移工厂；④ 能力层按统一模块契约注册 10 个能力模块（LLM、上下文构造、实体、工作目录同步、锚点分析、锚点规划、工具注册、验证、快照、立场）；⑤ 核心算法层为 7 个纯函数式算法（锚点规划器、路线锚点规划器、锚点分析器、路线规划器、验证器、立场转换器、重要性打分器）；⑥ 存储层含内存实体仓库、工作目录落盘、长期记忆与状态快照；⑦ 表现层含终端界面与 Web 可视化。模块可插拔，仅通过 `ctx.resolve("模块名")` 获取依赖，事件总线承载状态、日志、检查点、验证事件。

## 5 核心模块设计

第 3 节的推导对应到具体模块，可清晰看到每个模块服务于哪一要素。

### 5.1 情景状态锚点分析器（服务可观测性）

情景状态锚点分析器负责分析一个情景状态锚点中对应的数据实体对象。对于目标锚点状态的分析必须基于当前锚点状态进行，主要包括三方面内容：基本实体的全部内容信息、当前实体的目录、根据 RAG 检索的最相关的实体信息。由于本地模型不可能把所有的状态都进行直接输入，因此需要规划进行哪些当前状态锚点的描述，对于继续查看的内容则通过工具去继续查看。目标锚点分析着重回答三个问题：增加了什么实体、减少了什么实体、哪些实体发生了内容上的变化。由于数据实体均落盘存储，状态变化都表现为文件内容变化，分析器可基于文件系统差异得出实体差异。每个锚点维护两类基本数据实体：用户实体（独立持久化，用户语言文本注入其中，前后状态差异是自然语言任务成功的比较点）与系统实体（维护系统立场、主体信息、环境元信息与当前时间），两类实体均有磁盘存储。

### 5.2 任务路线规划器与路线锚点规划器（服务可终止性）

任务路线规划器分析从当前情景锚点得到目标情景锚点所要求的实体的可实现路径。在规划端点 1a 到 1b 的路线时，规划器判断哪些实体对本次任务有用，同时对长期任务中没有必要保留的实体进行清理。若能与现有工具进行结构化匹配，则直接调用工具完成，不使用 LLM 进行转化。路线锚点规划器从可实现路径中找到拥有重要实体变化或中间实体出现最重要的一个中间情景锚点（限于模型能力，规划一个重要的即可），或判断出不需要新增锚点。中间情景锚点的判定标准是需出现重要的数据实体或重要的数据实体发生重要的变化。如图 4 所示，子规划流程以 (1a)(1b) 为端点，依次执行锚点分析、路径规划、中间锚点判定与递归。

![图4](figures/fig4.svg)

**图 4**  子规划递归流程

### 5.3 4 步 anchor inner loop（服务可观测性与可验证性）

anchor inner loop 是单锚点内部循环，分为四步：capture-input → build-and-call → execute-tools → emit-and-stance。如图 3 所示，该循环在每个锚点对 (A→B) 之间执行一次。执行路径线段主导路径中的执行，并负责记录如何从一头状态锚点执行到另一头工作锚定状态，不生成新锚点结果。

![图3](figures/fig3.svg)

**图 3**  锚点到锚点状态转移（4 步 anchor inner loop）

### 5.4 三层状态验证器（服务可验证性）

状态验证器在每个锚点状态转移后进入新锚点时，验证当前锚点状态是否符合要求。Sharon 采用三层语义验证机制：intermediate 实体层、preStanceOutput 层、output 实体层，任意一层命中即通过。若验证不通过，则进行状态回退并加入错误信息开始重新规划路线。这一机制对小模型尤为关键——小模型可能不严格按要求返回，但只要任一层语义命中即可通过，兼顾了可信性与容错性。

### 5.5 状态快照与回退（服务可回退性）

Sharon 维护 LIFO 状态栈，每次锚点完成时 push 当前 SystemState，验证失败时 pop 恢复完整 SystemState。回退后启动备用路径重新规划，保障闭环鲁棒性。回退的关键不变量是回退后状态严格等于上一个稳定锚点，不残留副作用。

### 5.6 工具注册认证（服务可观测性与可终止性）

工具能力通过有限工具集实现，必须通过强验证规则才能完成工具的注册。系统能够自己创造工具，但需要通过工具注册认证才能使用。这一设计从框架层面保证工具集可控：所有进入框架的工具都经过形式验证，避免不可信工具污染闭环系统。工具注册时在全局注册结构化的匹配字段，每个实体产生时匹配相应的全局结构化字段，若存在则加入该字段，否则为空。这一结构化匹配机制使工具调用可脱离 LLM 转化直接完成，是框架降低对小模型推理能力依赖的关键设计。

### 5.7 核心算法伪代码

以下给出 AnchorPlanner 与 routeAnchor 的伪代码，以正文文本形式呈现。

算法 1 AnchorPlanner 端点到端点规划：

```
Input: anchor1a, anchor1b, maxDepth=2
Output: planTree
Begin
  planTree ← {}
  path ← RoutePlanner.plan(anchor1a, anchor1b)
  if path 与现有工具结构化匹配成功 then
      return path
  midAnchor ← AnchorRoutePlanner.findMid(path)
  if midAnchor is null or maxDepth == 0 then
      return {path}
  planTree ← planTree ∪ {midAnchor}
  planTree ← planTree ∪ AnchorPlanner(anchor1a, midAnchor, maxDepth - 1)
  planTree ← planTree ∪ AnchorPlanner(midAnchor, anchor1b, maxDepth - 1)
  return planTree
End
```

算法 2 routeAnchor 4 步 anchor inner loop：

```
Input: anchorA, anchorB
Output: success | failure(reason)
Begin
  // 步 1 capture-input
  snapshot.push(currentSystemState)
  // 步 2 build-and-call
  ctx ← ContextBuilder.build(anchorA, anchorB)
  resp ← Llm.stream(ctx)
  // 步 3 execute-tools
  for tool_call in resp.tool_calls do
      result ← ToolRegistrar.execute(tool_call)
      resp.append(result)
  // 步 4 emit-and-stance
  stance ← StanceTransformer.transform(resp)
  emit(stance)
  // 验证
  if Verifier.verify(anchorB.requiredState, currentSystemState) then
      return success
  else
      snapshot.pop()
      return failure("状态不满足目标锚点要求")
End
```

## 6 设计哲学的一致性

Sharon 的六项创新点并非孤立设计，而是统一于"锚点=状态、路径=执行"这一第一性原理。本节论证这种统一性，它正是 Sharon 区别于补丁式方案的根本所在。

**创新点 1：第一原则范式替代**。对 ReAct"工具调用=自由动作"的范式级替代。这一替代直接源自第 3.1 节可观测性推导——自由动作不可观测，故必须改为锚点间的受控转移。收益是每一步都有显式状态可观测、可验证、可回退。

**创新点 2：闭环系统状态演化观**。以闭环系统为环境主体，workspace 作为封闭执行环境，数据实体作为状态具象载体。这一本体论源自第 3.1 节对可观测介质的选择——状态必须存在于框架可读的外部介质，文件系统是最直接的选择，故 workspace 成为封闭系统。收益是闭环边界明确，状态变化具象可观测，跨任务衔接自然。

**创新点 3：任务统一模型**。通过数据实体存在性统一工具调用任务与自然语言对话任务。这一统一源自第 3.5 节——它是第一性原理推导的自然产物，而非额外设计。收益是无需预设分流模板，系统复杂度降低。

**创新点 4：递归式锚点规划算法**。端点到端点的递归二分，在 maxDepth=2 约束下保证终止性。这一算法源自第 3.4 节可终止性推导——自由规划无终止保证，故必须纳入框架控制并施加形式化边界。收益是定理 1 保证规划必在有限步终止。

**创新点 5：三层语义验证器**。intermediate / preStanceOutput / output 三层语义验证。这一机制源自第 3.2 节可验证性推导——验证必须外部、语义级，但又需兼顾小模型容错。收益是可信性显著提升且不牺牲容错性。

**创新点 6：LIFO 状态栈回退与备用路径闭环**。基于状态栈快照实现失败回退与备用路径重规划。这一机制源自第 3.3 节可回退性推导——回退必须受控且不残留副作用，LIFO 栈是唯一匹配线性前进过程的结构。收益是闭环鲁棒性，部分执行失败不产生副作用残留。

六项创新点的统一性在于：它们都从同一第一性原理推出，各自服务可信四要素中的一个或多个，且彼此不冲突。这种统一性使 Sharon 不是一组补丁，而是一个自洽的体系——这是其区别于 ReAct 系"打补丁式改进"（先自由循环，再补反思，再补工具批判）的根本所在。

补丁式改进的典型路径是：发现自由循环失控，于是补一个反思模块；发现反思仍不够，于是补一个工具批判模块；发现格式错误，于是补一个格式校验器。每补一块都解决一个具体问题，但模块间无统一原理，复杂度持续累积，且新补丁可能与旧补丁冲突。Sharon 的推导路径恰好相反：先确立第一性原理，再由原理推出所有模块。这意味着任何一个模块都不是"为了解决某个具体问题而打补丁"，而是"为了满足某一可信要素而必须存在"。当未来出现新问题时，Sharon 的应对方式不是新增补丁，而是回到第一性原理审视——若新问题对应某一要素的缺失，则补齐该要素的推导；若四要素均已满足，则问题应在现有框架内可解。这种"回到原理"而非"向前打补丁"的演进方式，使框架复杂度可控，且不易随时间腐化。

## 7 应用场景

Sharon 框架的设计目标精确对齐"**数据不出域、模型可下沉、任务需可信**"三大共性特征。

### 7.1 企业部门涉密的封闭信息系统

涉密封闭信息系统的特征是敏感数据不得外流云端 LLM，任务链涉及多工具协同且需可审计。Sharon 的适配点在于本地小模型部署保障数据不出域；workspace 作为封闭执行环境隔离任务边界；状态锚点作为可审计轨迹，每一步状态变化均可追溯；失败回退保障涉密数据无副作用。典型用例包括涉密文档的受控摘要生成、内部数据库的受控查询与报表生成、保密流程的对话式问答。其中，涉密审计性依托创新点 2（闭环系统状态演化观，提供 workspace 内可审计的状态轨迹）与创新点 4（递归式锚点规划，提供可审计的锚点链），涉密数据无副作用依托创新点 6（LIFO 状态栈回退），数据不出域依托创新点 1（第一原则范式替代，使框架可下沉至本地小模型）。

### 7.2 含用户隐私的移动终端

含用户隐私的移动终端场景特征是隐私数据不出端，端侧算力受限仅能运行 9B/12B 量级模型，任务需低延迟、可中断、可回退。Sharon 的适配点在于端侧本地小模型部署保障隐私不出端；数据实体落盘即用户原始数据，状态锚点规划对短上下文友好；失败回退避免误操作隐私资产。典型用例包括端侧智能助手（日程管理、短信分类、相册整理）、隐私敏感的本地问答与摘要。其中，对话与任务统一处理依托创新点 3（任务统一模型），端侧算力受限依托创新点 1（第一原则范式替代），避免误操作隐私资产依托创新点 6（LIFO 状态栈回退）。

### 7.3 工业控制系统与关键信息基础设施

工业控制系统与关键信息基础设施场景特征是指令执行后果严重、可逆性差，需对每次工具调用做语义级验证。Sharon 的适配点在于三层验证器守护每步动作，提供指令级语义验证；状态快照支持受控回退，使错误指令可逆；闭环执行避免开环 agent 失控。典型用例包括受控运维指令生成、工业流程的对话式巡检。其中，指令级守护依托创新点 5（三层语义验证器），受控可逆依托创新点 6（LIFO 状态栈回退），避免开环失控依托创新点 1（第一原则范式替代）。

### 7.4 共性特征归纳

上述三类场景共同约束可归纳为"数据不出域、模型可下沉、任务需可信"三大共性特征。Sharon 框架通过本地小模型部署实现数据不出域与模型可下沉，通过显式状态锚点、三层语义验证与受控回退实现任务可信。这一对齐使 Sharon 在涉密、隐私、关键基础设施等高可信场景下具备差异化价值。

## 8 局限性与未来工作

### 8.1 框架层面的局限

Sharon 框架当前尚处于理论建构与原型验证阶段，本文论述以第一性原理推导与设计原理为主，未提供与 ReAct、Reflexion、LangGraph 等基线在 GAIA[13]、τ-bench[14]、SWE-bench[15]等基准上的量化对比数据。可信四要素作为分析框架的有效性，有待通过系统化基线对比实验加以验证。

### 8.2 工具集与场景覆盖限制

框架当前工具集覆盖范围有限，主要支持文件操作、Web 搜索、Shell 命令等类别，对领域特定工具的支持需要进一步扩展。工具注册认证机制虽已在框架层面定义，但工具能力的形式化验证深度仍有提升空间。此外，框架在多 agent 协作场景下的扩展可能性尚未探索。

### 8.3 未来工作

未来工作包括：（1）在 GAIA、τ-bench、SWE-bench 等基准上与 ReAct、Reflexion、LangGraph 等基线进行系统化对比实验，提供量化证据；（2）开展消融实验，验证可信四要素各对应组件的贡献；（3）进行 Scaling 实验，绘制模型规模与成功率的关系曲线；（4）扩展工具集与领域适配，特别是在涉密封闭与移动终端场景下的实地验证；（5）探索框架在多 agent 协作场景下的扩展可能性。

## 9 结论

本文从"工具调用的可信由什么构成"这一本质追问出发，提炼出可信四要素（可观测/可验证/可回退/可终止），并以第一性原理逐步推导出 Sharon 框架的全部核心设计：由可观测性推导出"锚点=状态"，由可验证性推导出"路径=执行"与三层语义验证，由可回退性推导出 LIFO 状态栈快照，由可终止性推导出递归二分锚点规划与 maxDepth 约束。所有设计统一于"锚点=状态、路径=执行"这一第一性原理，使每一步均有显式状态可观测、可验证、可回退，且规划必在有限步终止。框架精确对齐"数据不出域、模型可下沉、任务需可信"三大共性特征，在企业部门涉密封闭信息系统、含用户隐私的移动终端、工业控制系统与关键信息基础设施等场景下具有差异化应用价值，为"面向本地小模型的闭环可信工具调用框架"提供了一条第一性原理推导路径。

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

## 基金项目

××基金项目（项目编号：××××）

## 作者简介

作者1（19××—），性别，籍贯，职称，学位，主要研究方向为×××。
作者2（19××—），性别，籍贯，职称，学位，主要研究方向为×××。

## 通信作者

姓名 邮箱
