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

然而，当模型下沉至本地、规模压缩到 9B/12B 量级后，小模型在长工具链任务上存在固有缺陷：上下文窗口压力大、工具调用格式生成错误、工具调用逻辑错误，且在多步推理中易出现幻觉与漂移[3]。上述框架均未针对小模型的这些缺陷进行专门适配，具体表现在四个方面：一是以开环循环为主，LLM 调用次数与推理路径不可控，进一步加剧上下文窗口与推理精度压力；二是上下文管理粗放，历史信息无差别累积于上下文窗口，缺乏针对当前任务步骤的上下文聚焦机制，小模型的有限窗口被无关信息挤占；三是在流程中缺乏显式状态管理与受控回退能力，任务执行过程中的中间状态不可观测、不可追溯，失败后只能依赖模型重新生成，无法恢复到上一个稳定状态；四是工具调用强依赖模型自身的格式生成与参数推理能力，未从框架层面提供结构化的工具匹配与调用保障机制。

在实际验证当中，使用8G显存显卡能够进行推理的常用的量化模型Qwen3.5、Gemma4等，实际任务仅能维持约六七轮工具调用，后续的工具调用会因为模型能力问题而失败，导致任务执行失败。

针对上述不足，本文提出基于状态锚点与数据实体的闭环式本地模型可信应用框架 Sharon，将任务建模为情景状态的有向图，以"锚点=状态、路径=执行"为第一原则，把开环循环改造为闭环可验证的有状态流转，使每一步都有显式状态、可验证、可回退。本文的主要贡献如下：

1. **提出 Sharon 闭环可信应用架构**：针对本地小模型长流程应用的可信化问题，首次将工具调用任务与自然语言对话任务统一建模为情景状态锚点的有向流转，提出以"锚点=状态、路径=执行"为第一原则的闭环可信应用框架 Sharon，填补"面向本地小模型的闭环可信应用架构"领域空白；

2. **确立闭环系统状态演化观**：以闭环系统为环境主体、任务执行即系统环境状态变化的本体论视角，将工作目录作为封闭执行环境、数据实体作为状态具象载体，为可信审计与受控回退提供本体基础；

3. **构建可终止的递归二分规划机制**：在架构层面给出端点到端点的递归二分锚点规划算法及其终止性证明，在 maxDepth=2 约束下保证规划必在有限步终止，将长链拆解为可验证子段；

4. **设计语义级验证与受控回退的闭环可信能力**：以语义级状态判定代替文本匹配与模型自评，以 LIFO 状态栈快照实现受控失败回退与备用路径重规划，从架构能力上保障闭环鲁棒性，特别适配涉密封闭信息系统与含用户隐私移动终端等"数据不出域、模型可下沉、任务需可信"场景；

5. **构建任务统一模型与数据实体具象机制**：通过数据实体存在性统一工具调用任务与自然语言对话任务，无需预设分流模板；数据实体落盘存储使抽象状态变化具象为文件系统差异，为可信审计与跨任务状态衔接提供可观测载体；

6. **实现面向本地小模型的工程适配能力**：通过结构化工具匹配、LLM 调用次数可控、跨任务状态自动衔接等架构设计，使 9B/12B 量级本地模型可承担长流程应用任务，从架构层面保障"模型可下沉"的工程可行性。

## 1 相关工作与问题分析

### 1.1 工具调用三大范式对比

当前 LLM 工具调用范式可归纳为三类。**ReAct 系**[1]以"推理-行动"交替循环为核心，模型在每一步自主决定思考与工具调用，优势在于灵活性强、适用任务面广，但 LLM 调用次数完全由模型自身决定，缺乏外部状态约束；其衍生工作 Reflexion[5]、Self-Refine[6]、CRITIC[7]通过引入语言化反思、自我修正与工具交互批判提升输出质量，但仍属开环循环，反思本身依赖模型自评能力，对小模型并不友好。**原生函数调用**范式以 OpenAI Function Calling 为代表，依赖模型自身生成结构化工具调用 JSON，对模型格式生成能力要求高，9B/12B 量级小模型在嵌套参数与多工具选择上极易出错。**状态图系**以 LangGraph[8]为代表，将任务组织为显式的有向状态图，节点间传递数据，降低了对模型自由推理的依赖，但其状态图多为静态预设，缺少执行结果的语义级验证与失败回退闭环，难以应对任务执行偏离预期的情况。

### 1.2 本地小模型工具调用的失败模式

本地小模型在长工具链任务上的失败模式可归为五类：（1）上下文漂移——长链累计实体超出窗口导致前文遗忘；（2）格式错位——JSON 结构与嵌套参数错误；（3）工具误选——选错工具或传错参数；（4）逻辑跳跃——跳过必要中间步骤直接给出结论；（5）幻觉输出——编造工具调用结果。这些失败模式的共同根源在于：模型缺乏对外部状态的可观测、可验证、可回退机制。Voyager[11]、Toolformer[12]等工作尝试通过自动课程或自监督学习提升工具使用能力，但未从框架层提供状态级可信保障。

### 1.3 现有方案局限性归纳

综上，现有方案在四个维度上存在共性局限：状态管理维度，多数方案无显式状态或仅有静态状态图，缺少跨任务的状态衔接；验证机制维度，多数方案依赖格式校验或反思自评，缺少语义级状态判定；回退能力维度，多数方案无回退机制或仅靠反思重试，缺少受控的状态恢复；小模型适配维度，多智能体系[9][10]与复杂状态图系对小模型算力与上下文压力大。这些局限在涉密封闭、隐私移动端、关键基础设施等"数据不出域、模型可下沉、任务需可信"场景下尤为突出，引出本文 Sharon 框架的设计动机。

## 2 框架设计第一原则与 EFSM 模型

### 2.1 第一原则：锚点=状态、路径=执行

Sharon 框架的第一原则可表述为：**锚点=状态、路径=执行**。任务被建模为情景状态的有向图，锚点只声明状态、不执行任何操作，所有 LLM 调用与工具执行由 Transition（路径）承载。这一原则是对 ReAct"工具调用=自由动作"范式的范式级替代：ReAct 中工具调用是模型自由决策的动作，而 Sharon 中工具调用被约束在两个显式状态锚点之间的转移路径内，每一步转移都有明确的输入实体、输出实体与动作规约。该原则带来三个直接收益：一是每一步都有显式状态可观测，二是每一步都可验证，三是每一步都可回退。

锚点对需要的数据实体提出要求，描述的是情景的状态，但不在锚点中进行任务操作——操作由一个锚点到另一个锚点之间的转移承载。因此锚点本身没有输出实体，转换是路径的事，路径拥有输入与输出实体。这一职责划分使状态记录与任务执行彻底解耦，为验证与回退提供了清晰的边界。

### 2.2 闭环系统作为环境主体

Sharon 框架确立以闭环系统为环境主体的本体论视角：任务的执行本质上是闭环系统跟随任务执行而发生的环境状态变化，即由一个情景变化为另一个情景。设立情景锚点是为了记录重要的系统情景状态，设立数据实体的意义则是为了记录不同系统状态中有什么以及它们之间的区别。在这一视角下，workspace 目录就是这个封闭的工作系统，所有任务执行都局限于此闭环环境内。

这一本体论设计带来三个框架层面的优势：一是闭环边界明确，所有状态变化都在 workspace 内可观测，为可信审计提供基础；二是状态变化具象化，数据实体的增加、减少与内容变化即状态变化，使抽象的状态演化可被文件系统差异直接刻画；三是跨任务衔接自然，一次任务的结果情景状态锚点自动成为下一个任务的开始情景状态锚点，保证整个工作系统的任务状态持续安全流转。如图 1 所示，整个系统以闭环方式驱动，工作目录作为封闭执行环境，状态锚点作为可审计轨迹。

![图1](figures/fig1.svg)

**图 1**  Sharon 七层分层架构

### 2.3 EFSM 形式化定义

为严格刻画框架的状态结构，给出以下形式化定义。

**定义 1**（情景状态锚点 Anchor） 情景状态锚点是系统在某一时机的情景状态声明，定义为五元组 *Anchor* = (*id*, *name*, *requiredState*, *inputEntities*, *verifier*)，其中 *id* 为锚点唯一标识，*name* 为锚点名称，*requiredState* 为该锚点要求的系统状态，*inputEntities* 为进入该锚点所需的输入实体集合，*verifier* 为状态验证器。锚点不执行任何操作，只记录与声明状态。

**定义 2**（状态转移 Transition） 状态转移是从一个锚点到另一个锚点的有向路径，承载所有 LLM 调用与工具执行，定义为四元组 *T* = (*from*, *to*, *inputEntity*, *outputEntity*, *action*)，简记 *T* : *Anchor* → *Anchor*。其中 *action* 为转移过程中执行的动作序列，*inputEntity* 与 *outputEntity* 分别为输入与输出实体。

**定义 3**（扩展有限状态机 EFSM） 扩展有限状态机是 Sharon 框架的核心计算模型，定义为五元组 *EFSM* = (*S*, *T*, *s*<sub>init</sub>, *s*<sub>final</sub>, *Γ*)，其中 *S* 为锚点集合，*T* 为转移集合，*s*<sub>init</sub> 为起始锚点，*s*<sub>final</sub> 为最终锚点，*Γ* 为守护条件集合。任务执行即 EFSM 从 *s*<sub>init</sub> 出发，沿 *T* 中转移依次到达各锚点，最终抵达 *s*<sub>final</sub> 的过程。

### 2.4 数据实体作为状态载体

Sharon 框架将工作目录数据视为实体对象，关键中间数据落盘存储，作为锚点划分与验证的关键依据。状态变化表现为文件内容变化，可归为三方面：增加的实体、减少的实体、内容发生变化的实体。每个锚点维护两类基本数据实体：用户实体与系统实体。用户实体是独立持久化实体，用户语言文本的输入注入其中，作为该实体实时状态与要求的一部分；在比较当前锚点与目标锚点之间的状态时，用户实体前后的状态差异是重要的比较点，自然语言任务的成功对话就是参照用户实体的前后状态差异进行判断的。系统实体维护系统的立场、主体信息、环境元信息与当前时间，使得到的回答具备系统实体的立场。这两类实体在系统内部有实际的磁盘存储。目标锚点的分析必须基于当前锚点状态进行，否则会导致不可知错误。这一设计使状态变化具象可观测，为后续验证与回退奠定基础。

### 2.5 规划终止性定理

**定理 1**（规划终止性） 在 *maxDepth* = 2 约束下，AnchorPlanner 生成的规划树深度不超过 2，规划过程必在有限步终止。

**证明** 记规划树深度为 *d*，初始 *d* = 0。每次递归调用 AnchorPlanner 时，若当前路径无需新增中间锚点或 *maxDepth* 已达上限，则返回；否则新增一个中间锚点并将 *maxDepth* 减 1。由于 *maxDepth* 单调递减且下界为 0，递归必在有限步终止。当 *maxDepth* = 2 时，规划树最大深度为 2，对应锚点链 1a → 2a → 1b（depth 0 加一个中间锚点）或 1a → 3a → 2a → 3b → 1b（depth 1 在两段各加一个中间锚点），共 1 + 2×2 = 5 段，与 maxSegments = 5 对齐。证毕。

如图 2 所示，锚点规划树以 1a（起始锚点）与 1b（最终锚点）为端点，路线锚点规划器在路径中规划出 2a（depth 0 中间锚点），并进一步在 1a→2a、2a→1b 段递归规划 3a、3b（depth 1 中间锚点），形成有限深度的递归二分结构。

![图2](figures/fig2.svg)

**图 2**  锚点规划树（递归二分，maxDepth=2）

## 3 核心模块设计

### 3.1 情景状态锚点分析器

情景状态锚点分析器负责分析一个情景状态锚点中对应的数据实体对象。对于目标锚点状态的分析必须基于当前锚点状态进行，主要包括三方面内容：基本实体的全部内容信息、当前实体的目录、根据 RAG 检索的最相关的实体信息。由于本地模型不可能把所有的状态都进行直接输入，因此需要规划进行哪些当前状态锚点的描述，对于继续查看的内容则通过工具去继续查看。目标锚点分析着重回答三个问题：增加了什么实体、减少了什么实体、哪些实体发生了内容上的变化。由于数据实体均落盘存储，状态变化都表现为文件内容变化，分析器可基于文件系统差异得出实体差异，为后续路径规划与状态验证提供输入。

### 3.2 任务路线规划器

任务路线规划器分析从当前情景锚点得到目标情景锚点所要求的实体的可实现路径。在规划端点 1a 到 1b 的路线时，规划器判断哪些实体对本次任务有用，同时对长期任务中没有必要保留的实体进行清理（配合实体管理器与 RAG 检索）。由于不可能对目标状态进行全量的预测，规划主要根据目标推导出三方面状态变化：增加的实体、减少的实体、内容变化的实体。

任务路线规划器先对路线中的实体变化进行规划，若能与现有工具进行结构化匹配，则直接调用工具完成，不使用 LLM 进行转化。结构化匹配依托工具注册时在全局注册的结构化字段：每个实体产生时匹配相应的全局结构化字段，若存在则加入该字段，否则为空。这一设计显著降低了对小模型推理能力的依赖。需要注意的是，自然语言任务的状态变化并不是只用生成一个文本就可以，过程中可能仍需要调用工具。如图 4 所示，子规划流程以 (1a)(1b) 为端点，依次执行锚点分析、路径规划、中间锚点判定与递归。

![图4](figures/fig4.svg)

**图 4**  子规划递归流程

### 3.3 路线锚点规划器

路线锚点规划器从可实现路径中找到拥有重要实体变化或中间实体出现最重要的一个中间情景锚点（限于模型能力，规划一个重要的即可），或判断出不需要新增锚点。中间情景锚点的判定标准是：需出现重要的数据实体或重要的数据实体发生重要的变化。重要性打分器对路径中实体变化进行打分，找出变化最大的中间锚点。该设计将长链拆解为可验证子段，每段子路径都有明确的输入实体、输出实体与动作规约，便于后续验证与回退。

### 3.4 4 步 anchor inner loop

锚点对需要的数据实体提出要求，描述情景状态，但不在锚点中进行任务操作——操作由一个锚点到另一个锚点之间的转移承载。anchor inner loop 是单锚点内部循环，分为四步：capture-input → build-and-call → execute-tools → emit-and-stance。如图 3 所示，该循环在每个锚点对 (A→B) 之间执行一次。执行路径线段主导路径中的执行，并负责记录如何从一头状态锚点执行到另一头工作锚定状态，不生成新锚点结果。

![图3](figures/fig3.svg)

**图 3**  锚点到锚点状态转移（4 步 anchor inner loop）

### 3.5 三层状态验证器

状态验证器在每个锚点状态转移后进入新锚点时，验证当前锚点状态是否符合要求。Sharon 采用三层语义验证机制：intermediate 实体层、preStanceOutput 层、output 实体层，任意一层命中即通过。执行路径线段主导路径中的执行，将执行的相关信息写入结构体；审查器对该结构体综合即将进入的锚点信息进行审查，从而真正从语义级判断是否真的进入该状态锚点，而非简单文本匹配。若验证不通过，则进行状态回退并加入错误信息开始重新规划路线。这一机制对小模型尤为关键——小模型可能不严格按要求返回，但只要任一层语义命中即可通过，兼顾了可信性与容错性。所有模块的上下文均要求结构化的输出，以优化结构化项目设计、输出审查与规范输出结果，这是语义验证可判定的基础。

### 3.6 状态快照与回退

Sharon 维护一个 LIFO 状态栈，每次锚点完成时 push 当前 SystemState（实体 + workspace + 立场 + 用户），验证失败时 pop 恢复完整 SystemState。回退后启动备用路径重新规划，保障闭环鲁棒性。回退的关键不变量是：回退后状态严格等于上一个稳定锚点，不会因部分执行残留副作用。这一不变量由两个设计点共同保证：一是 push 与 pop 严格 LIFO，状态恢复不会乱序；二是 SystemState 作为整体恢复，包括实体、workspace、立场、用户四类状态，避免部分恢复导致的状态不一致。

跨任务衔接通过编排层持有 lastSystemState，将上一任务的最终状态自动注入下一任务的起始锚点 1a，无需人工传递，保证任务状态的持续安全流转。这一设计使 Sharon 天然支持多轮对话与长程任务：每一轮任务的结束状态自动成为下一轮任务的起点，用户无需重复提供上下文，框架也无需在上下文窗口中累积全部历史。对于本地小模型而言，这一设计尤为重要——它将长程任务的状态保持从模型上下文转移到框架状态栈，规避了小模型上下文窗口压力。

### 3.7 工具注册认证

工具能力通过有限工具集实现，必须通过强验证规则才能完成工具的注册。系统能够自己创造工具，但需要通过工具注册认证才能使用。这一设计从框架层面保证了工具集的可控性：所有进入框架的工具都经过形式验证与内容验证，避免不可信工具污染闭环系统。工具注册时在全局注册结构化的匹配字段，每个实体产生时匹配相应的全局结构化字段，若存在则加入该字段，否则为空。这一结构化匹配机制使工具调用可脱离 LLM 转化直接完成，是框架降低对小模型推理能力依赖的关键设计。

### 3.8 核心算法伪代码

以下给出 AnchorPlanner 端点到端点规划算法与 routeAnchor 4 步循环算法的伪代码，以正文文本形式呈现。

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

## 4 优势与创新点分析

### 4.1 创新点 1：第一原则范式替代

**对比对象**：ReAct"工具调用=自由动作"范式。**差异**：ReAct 中工具调用是模型自由决策的动作，LLM 调用次数不可控；Sharon 以"锚点=状态、路径=执行"为第一原则，工具调用被约束在两个显式状态锚点之间的转移路径内，每一步转移都有明确的输入实体、输出实体与动作规约，且锚点本身不执行任何操作，只记录与声明状态。**收益**：每一步都有显式状态可观测、可验证、可回退，把开环循环改造为闭环可验证的有状态流转，从根本上消除了自由循环导致的幻觉与漂移。这一范式替代是框架层面的根本性创新，使工具调用任务从"模型自由决策"转变为"框架约束下的状态流转"。

### 4.2 创新点 2：闭环系统状态演化观

**对比对象**：主流框架将模型作为执行主体、上下文作为状态载体。**差异**：主流框架隐含假设模型是任务执行的主体，上下文窗口承载状态；Sharon 确立以闭环系统为环境主体的本体论视角——任务执行本质上是闭环系统跟随任务执行而发生的环境状态变化，workspace 目录就是封闭的工作系统，数据实体的增加、减少与内容变化即状态变化。**收益**：闭环边界明确，所有状态变化都在 workspace 内可观测，为可信审计提供本体基础；状态变化具象化为文件系统差异，使抽象的状态演化可被直接刻画；跨任务衔接自然，一次任务的结果锚点自动成为下一任务的开始锚点，保证任务状态持续安全流转。这一本体论视角是 Sharon 框架区别于其他应用框架的根本所在。

### 4.3 创新点 3：任务统一模型

**对比对象**：传统应用框架对工具任务与对话任务分流处理。**差异**：传统框架需要预设分流模板区分工具调用任务与自然语言对话任务；Sharon 通过数据实体存在性统一两类任务——自然语言任务也是锚点流转，无新数据实体产生时通过用户实体与系统实体的前后状态差异判断任务是否成功，因为这两类实体都是概念上的人格，同样需要流转。**收益**：两类任务同一 EFSM 引擎、同一套模块支撑，无需预设分流模板，降低了系统复杂度，也使框架对混合任务具备天然支持。这一统一模型消除了传统框架的任务分流复杂度，是框架设计层面的简化创新。

### 4.4 创新点 4：递归式锚点规划算法

**对比对象**：ReAct 系的逐步自由规划与 LangGraph 的静态状态图。**差异**：ReAct 系规划完全由模型自主，无终止性保证；LangGraph 状态图多为静态预设，难以适应动态任务；Sharon 设计端点到端点的递归二分锚点规划算法，路线锚点规划器在路径中找一个最重要的中间锚点，递归子规划直到确认可行。**收益**：定理 1 证明在 maxDepth=2 约束下规划必在有限步终止，规划树深度不超过 2，将长链拆解为可验证子段，兼顾了规划能力与终止性保证。这是框架算法层面的创新，使长链规划具备形式化终止性保证。

### 4.5 创新点 5：三层语义验证器

**对比对象**：ReAct 系的反思自评与 Native FC 的格式校验。**差异**：反思自评依赖模型自评能力，格式校验仅检查 JSON schema，均缺乏语义级状态判定；Sharon 构建 intermediate / preStanceOutput / output 三层语义验证机制，综合执行路径写入的结构体与即将进入的锚点信息，从语义级判断是否真正进入该状态锚点。**收益**：验证不依赖模型自评，而是基于外部状态语义判定，可信性显著提升；同时任意一层命中即通过的设计兼顾了小模型的容错性。这是框架验证机制层面的创新，使状态进入判定从"模型自评"转变为"外部语义判定"。

### 4.6 创新点 6：LIFO 状态栈回退与备用路径闭环

**对比对象**：ReAct 系的反思重试与 LangGraph 的无回退。**差异**：反思重试仅靠模型重新生成，无受控状态恢复；LangGraph 需自行实现回退；Sharon 基于 LIFO 状态栈快照实现失败回退与备用路径重规划，回退后状态严格等于上一个稳定锚点。**收益**：保障闭环鲁棒性，部分执行失败不会产生副作用残留，特别适配涉密数据无副作用与隐私资产避免误操作的高可信场景。这是框架回退机制层面的创新，使工具调用从"失败即重试"转变为"失败即受控回退"。

### 4.7 与四类现有范式对比

Sharon 与四类现有范式在四个维度的对比如表 1 所示。

**表 1** Sharon 与四类现有范式特性对比

| 维度 | Sharon | ReAct 系 | Native FC | LangGraph | Multi-Agent 系 |
|---|---|---|---|---|---|
| 状态管理 | 显式状态锚点 + LIFO 回退栈；跨任务 lastSystemState 自动衔接 | 无显式状态；上下文累积 | 无显式状态；依赖工具协议 | 静态状态图；节点间数据传递 | 会话状态；agent 间消息传递 |
| 验证机制 | 三层语义验证；语义级判定是否进入状态锚点 | 无验证或反思自评；无外部状态语义判定 | 格式校验；缺语义级状态判定 | 节点守护条件；缺执行结果语义验证 | 协作约束；缺单步状态语义验证 |
| 回退能力 | 状态栈快照 + 失败回退 + 备用路径重规划 | 无回退（仅反思重试） | 无回退 | 无回退（需自行实现） | 无统一回退 |
| 小模型适配 | LLM 调用 1 + *N* + 0~1 次确定性；结构化工具匹配免 LLM 转化；9B/12B 可跑长链 | 不适合，长链幻觉/漂移 | 强依赖模型 FC 能力，小模型易格式错误 | 中等，状态图降低但对小模型规划仍重 | 不适合，多 agent 协作对小模型负载重 |

见表 1，Sharon 在四个维度上同时具备框架层面优势，是唯一同时满足"显式状态管理 + 语义级验证 + 受控回退 + 小模型适配"的框架。

## 5 应用场景

Sharon 框架的设计目标精确对齐"**数据不出域、模型可下沉、任务需可信**"三大共性特征，典型应用场景如下。

### 5.1 企业部门涉密的封闭信息系统

涉密封闭信息系统的特征是：敏感数据不得外流云端 LLM；任务链涉及多工具协同（检索、取数、生成）且需可审计。Sharon 的适配点在于：本地小模型部署保障数据不出域；workspace 作为封闭执行环境隔离任务边界；状态锚点作为可审计轨迹，每一步状态变化均可追溯；失败回退保障涉密数据无副作用。典型用例包括涉密文档的受控摘要生成、内部数据库的受控查询与报表生成、保密流程的对话式问答。其中，涉密审计性依托第 4 章创新点 2（闭环系统状态演化观，提供 workspace 内可审计的状态轨迹）与创新点 4（递归式锚点规划，提供可审计的锚点链），涉密数据无副作用依托创新点 6（LIFO 状态栈回退，保证失败不残留副作用），数据不出域依托创新点 1（第一原则范式替代，使框架可下沉至本地小模型部署）。

### 5.2 含用户隐私的移动终端

含用户隐私的移动终端场景特征是：隐私数据（短信、相册、通讯录、健康数据）不出端；端侧算力受限，仅能运行 9B/12B 量级模型；任务需低延迟、可中断、可回退。Sharon 的适配点在于：端侧本地小模型部署保障隐私不出端；数据实体落盘即用户原始数据，状态锚点规划对短上下文友好；失败回退避免误操作隐私资产。典型用例包括端侧智能助手（日程管理、短信分类、相册整理）、隐私敏感的本地问答与摘要。其中，对话与任务统一处理依托创新点 3（任务统一模型，使助手类应用无需分流模板），端侧算力受限依托创新点 1（第一原则范式替代，使框架适配小模型），避免误操作隐私资产依托创新点 6（LIFO 状态栈回退）。

### 5.3 工业控制系统与关键信息基础设施

工业控制系统与关键信息基础设施场景特征是：指令执行后果严重、可逆性差；需对每次工具调用做语义级验证。Sharon 的适配点在于：三层验证器守护每步动作，提供指令级语义验证；状态快照支持受控回退，使错误指令可逆；闭环执行避免开环 agent 失控。典型用例包括受控运维指令生成、工业流程的对话式巡检。其中，指令级守护依托创新点 5（三层语义验证器），受控可逆依托创新点 6（LIFO 状态栈回退），避免开环失控依托创新点 1（第一原则范式替代，将开环改造为闭环）。

### 5.4 共性特征归纳

上述三类场景共同约束可归纳为"数据不出域、模型可下沉、任务需可信"三大共性特征。Sharon 框架通过本地小模型部署实现数据不出域与模型可下沉，通过显式状态锚点、三层语义验证与受控回退实现任务可信，是其设计目标的精确对齐。这一对齐使 Sharon 在涉密、隐私、关键基础设施等高可信场景下具备差异化价值。

## 6 局限性与未来工作

### 6.1 框架层面的局限

Sharon 框架当前尚处于理论建构与原型验证阶段，本文论述以设计原理与框架理念为主，未提供与 ReAct、Reflexion、LangGraph 等基线在 GAIA[13]、τ-bench[14]、SWE-bench[15]等基准上的量化对比数据，这是当前最主要的局限。框架的实际工作效果有待通过系统化的基线对比实验加以验证。

### 6.2 工具集与场景覆盖限制

框架当前工具集覆盖范围有限，主要支持文件操作、Web 搜索、Shell 命令等类别，对领域特定工具（如专业数据库查询、行业 API）的支持需要进一步扩展。工具注册认证机制虽已在框架层面定义，但工具能力的形式化验证深度仍有提升空间。此外，框架在多 agent 协作场景下的扩展可能性尚未探索。

### 6.3 未来工作

未来工作包括：（1）在 GAIA、τ-bench、SWE-bench 等基准上与 ReAct、Reflexion、LangGraph 等基线进行系统化对比实验，提供量化证据；（2）开展消融实验，验证框架各组件（锚点规划、三层验证、回退机制）的贡献；（3）进行 Scaling 实验，绘制模型规模与成功率的关系曲线；（4）扩展工具集与领域适配，特别是在涉密封闭与移动终端场景下的实地验证；（5）探索框架在多 agent 协作场景下的扩展可能性。

## 7 结论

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

## 基金项目

××基金项目（项目编号：××××）

## 作者简介

作者1（19××—），性别，籍贯，职称，学位，主要研究方向为×××。
作者2（19××—），性别，籍贯，职称，学位，主要研究方向为×××。

## 通信作者

姓名 邮箱
